import { createContext, useCallback, useContext, useEffect, useMemo, useState } from 'react'
import { supabase, setIdentity, familyExists } from '../lib/supabaseClient'

const FAMILY_ID_KEY = 'kinship_family_id'
const MEMBER_ID_KEY = 'kinship_member_id'
const PARENT_AUTH_KEY = 'kinship_parent_auth'

const FamilyContext = createContext(null)

function readParentAuth() {
  try {
    const raw = localStorage.getItem(PARENT_AUTH_KEY)
    if (!raw) return null
    const parsed = JSON.parse(raw)
    if (!parsed?.token || !parsed?.memberId) return null
    return parsed
  } catch {
    return null
  }
}

// 온보딩에서 고른 띠(avatar)는 create_family(p_members)로 넘어간다. 그런데 한동안
// create_family()가 avatar를 members에 넣지 않아, 고른 띠가 버려지고 홈·PIN 화면에는
// 이름 해시로 만든 엉뚱한 동물이 보였다(지금은 SQL도 고쳤다).
// 구버전 함수가 남아 있는 DB에서도 바로 고쳐지도록, 가족을 만든 직후 빠진 띠를 채워 넣는다.
// 이미 저장되어 있다면 읽어보기만 하고 아무것도 쓰지 않는다.
async function fillMissingAvatars(familyId, drafts) {
  try {
    const wanted = drafts.filter((m) => m.avatar)
    if (!wanted.length) return

    setIdentity({ familyId, memberId: null, parentToken: null })
    const { data: rows, error } = await supabase
      .from('members')
      .select('member_id, name, role, avatar')
      .eq('family_id', familyId)
      .order('created_at')
      .order('member_id')
    if (error || !rows?.length) return
    if (!rows.some((row) => !row.avatar)) return

    // 새 가족에는 아직 PIN이 없으므로 부모는 is_parent() 권한을 갖는다(첫 부모와 같은 조건).
    const acting = rows.find((row) => row.role === 'parent')
    if (!acting) return
    setIdentity({ familyId, memberId: acting.member_id, parentToken: null })

    // 이름·역할은 같고 띠만 빠진 구성원을 초안과 짝지어 채운다.
    const pool = [...wanted]
    for (const row of rows.filter((r) => !r.avatar)) {
      const idx = pool.findIndex((d) => d.name === row.name && d.role === row.role)
      if (idx === -1) continue
      const [draft] = pool.splice(idx, 1)
      await supabase.rpc('update_family_member', {
        p_member_id: row.member_id,
        p_name: row.name,
        p_role: row.role,
        p_avatar: draft.avatar,
      })
    }
  } catch {
    // 띠를 채우지 못해도 가족은 이미 만들어졌다. 여기서 실패를 던지면
    // 온보딩이 '가족 생성 실패'로 보이고, 다시 시도하면 이름 중복에 걸린다.
  }
}

export function FamilyProvider({ children }) {
  const [familyId, setFamilyId] = useState(() => localStorage.getItem(FAMILY_ID_KEY))
  // "지금 누구로 앱을 쓰는 중인지". 자기신고값이므로 자녀 수준 동작에만 근거가 된다.
  const [currentMemberId, setCurrentMemberId] = useState(() => localStorage.getItem(MEMBER_ID_KEY))
  // parent_login()이 발급한 토큰. 부모 권한의 유일한 근거.
  const [parentAuth, setParentAuth] = useState(readParentAuth)
  const [members, setMembers] = useState([])
  const [familyName, setFamilyName] = useState(null)
  const [loading, setLoading] = useState(true)
  const [loadError, setLoadError] = useState(null)

  const authExpired = parentAuth?.expiresAt ? new Date(parentAuth.expiresAt).getTime() <= Date.now() : false

  // 토큰은 그 토큰의 주인으로 앱을 쓰고 있을 때만 보낸다.
  // 부모가 로그인한 뒤 자녀로 전환했는데 토큰이 계속 실려 나가면
  // 그 자녀가 부모 권한을 그대로 쓰게 된다.
  const activeToken =
    parentAuth && !authExpired && parentAuth.memberId === currentMemberId ? parentAuth.token : null

  // 렌더 시점에 동기적으로 반영한다(useEffect가 아니다). supabase 클라이언트는 앱 전체에서
  // 하나뿐인 싱글톤이고 이 값들을 fetch가 요청마다 읽어가므로, 자식 컴포넌트의 effect가
  // 실행되기 전에(= 이 컴포넌트의 렌더가 커밋되기 전에) 최신 신원이 반영되어 있어야 한다.
  // useEffect로 미루면 "새 memberId로 리렌더 → 자식 마운트·effect 발동 → 아직 이전 identity로
  // fetch가 나감 → 뒤늦게 identity effect 실행"이라는 순서가 생길 수 있다.
  setIdentity({ familyId, memberId: currentMemberId, parentToken: activeToken })

  const setCurrentMember = useCallback((memberId) => {
    if (memberId) localStorage.setItem(MEMBER_ID_KEY, memberId)
    else localStorage.removeItem(MEMBER_ID_KEY)
    setCurrentMemberId(memberId || null)
  }, [])

  const clearParentAuth = useCallback(() => {
    localStorage.removeItem(PARENT_AUTH_KEY)
    setParentAuth(null)
  }, [])

  const clearFamily = useCallback(() => {
    localStorage.removeItem(FAMILY_ID_KEY)
    localStorage.removeItem(MEMBER_ID_KEY)
    localStorage.removeItem(PARENT_AUTH_KEY)
    setFamilyId(null)
    setCurrentMemberId(null)
    setParentAuth(null)
    setMembers([])
    setFamilyName(null)
    setLoadError(null)
  }, [])

  // 만료된 토큰은 붙들고 있을 이유가 없다
  useEffect(() => {
    if (parentAuth && authExpired) clearParentAuth()
  }, [parentAuth, authExpired, clearParentAuth])

  const reload = useCallback(async () => {
    if (!familyId) {
      setMembers([])
      setFamilyName(null)
      setLoadError(null)
      setLoading(false)
      return
    }
    setLoading(true)
    setLoadError(null)

    // localStorage의 family_id가 실제로 살아있는지 먼저 확인한다.
    // 존재하지 않는 id로는 모든 조회가 에러 없이 빈 배열을 돌려주기 때문에,
    // 확인하지 않으면 빠져나갈 수 없는 빈 화면에 갇힌다.
    const { data: family, error: familyError } = await supabase
      .from('families')
      .select('family_id, name')
      .eq('family_id', familyId)
      .maybeSingle()

    if (familyError) {
      setLoadError('network')
      setLoading(false)
      return
    }
    if (!family) {
      clearFamily()
      return
    }
    setFamilyName(family.name || null)

    const { data, error } = await supabase.from('members').select('*').order('created_at').order('member_id')
    if (error) {
      setLoadError('network')
      setLoading(false)
      return
    }
    setMembers(data || [])
    setLoading(false)
  }, [familyId, clearFamily])

  useEffect(() => {
    reload()
  }, [reload])

  // 가족 생성은 create_family() RPC 한 번으로 처리한다.
  // 클라이언트에서 families → members를 따로 insert하면 (a) members 실패 시
  // families가 고아로 남고, (b) members 쓰기 정책이 부모 전용이라 최초 생성이 막히고,
  // (c) families의 INSERT ... RETURNING이 SELECT 정책에 걸린다.
  // RPC 자체는 family_id를 요구하지 않으므로 헤더 없이도 호출된다.
  const createFamily = useCallback(async (name, memberDrafts) => {
    const { data, error } = await supabase.rpc('create_family', {
      p_name: name,
      p_members: memberDrafts.map((m) => ({ name: m.name, role: m.role, avatar: m.avatar || null })),
    })
    // 이름 중복은 두 가지 모양으로 올라온다. create_family가 unique_violation을 잡으면
    // {ok:false, error:'name_taken'}으로 오지만, 그 함수 정의가 아직 갱신되지 않았거나
    // 다른 경로로 제약에 걸리면 Postgres 오류(23505)가 그대로 온다. 어느 쪽이든
    // 화면에서는 같은 안내가 나와야 하므로 여기서 하나의 코드로 정리한다.
    if (error) {
      if (error.code === '23505' || /families_name_unique_idx|duplicate key/i.test(error.message || '')) {
        throw new Error('name_taken')
      }
      throw error
    }
    if (!data?.ok) throw new Error(data?.error || 'create_family_failed')

    localStorage.setItem(FAMILY_ID_KEY, data.family_id)
    // 고른 띠가 저장되었는지 확인하고, 빠졌으면(구버전 create_family 함수) 채워 넣는다.
    // setFamilyId보다 먼저 끝내야 이어지는 reload()가 채워진 값을 읽는다.
    await fillMissingAvatars(data.family_id, memberDrafts)
    setFamilyId(data.family_id)
    return data.family_id
  }, [])

  // 이미 만들어진 가족을 다른 기기/브라우저에서 이어서 쓰기 위한 경로.
  // 이게 없으면 localStorage가 비워질 때마다 온보딩을 처음부터 다시 해야 한다.
  const joinFamily = useCallback(async (rawId) => {
    const id = (rawId || '').trim()
    if (!/^[0-9a-fA-F-]{36}$/.test(id)) return { ok: false, error: 'format' }
    let family
    try {
      family = await familyExists(id)
    } catch {
      return { ok: false, error: 'network' }
    }
    if (!family) return { ok: false, error: 'not_found' }
    localStorage.setItem(FAMILY_ID_KEY, id)
    localStorage.removeItem(MEMBER_ID_KEY)
    localStorage.removeItem(PARENT_AUTH_KEY)
    setCurrentMemberId(null)
    setParentAuth(null)
    setFamilyId(id)
    return { ok: true, name: family.name }
  }, [])

  const parentLogin = useCallback(async (memberId, pin) => {
    const { data, error } = await supabase.rpc('parent_login', { p_member_id: memberId, p_pin: pin })
    if (error) return { ok: false, error: 'network' }
    if (data?.ok) {
      const auth = { token: data.token, memberId: data.member_id, expiresAt: data.expires_at }
      localStorage.setItem(PARENT_AUTH_KEY, JSON.stringify(auth))
      setParentAuth(auth)
    }
    return data
  }, [])

  const parentLogout = useCallback(async () => {
    await supabase.rpc('parent_logout')
    clearParentAuth()
  }, [clearParentAuth])

  // 이 부모가 PIN을 정해 두었는지 물어보는 읽기 전용 RPC.
  // parent_login()으로 짐작하면 틀린 PIN 한 번이 실패 횟수로 쌓이므로 따로 둘다.
  // 함수가 아직 DB에 없으면(마이그레이션 전) null을 돌려주고, 화면은 기존 동작을 유지한다.
  const parentPinStatus = useCallback(async (memberId) => {
    const { data, error } = await supabase.rpc('parent_pin_status', { p_member_id: memberId })
    if (error || !data?.ok) return null
    return data
  }, [])

  const setParentPin = useCallback(async (memberId, newPin, oldPin = null) => {
    const { data, error } = await supabase.rpc('set_parent_pin', {
      p_member_id: memberId,
      p_new_pin: newPin,
      p_old_pin: oldPin,
    })
    if (error) return { ok: false, error: 'network' }
    return data
  }, [])

  // 가족 식구 추가 (RPC 우선, fallback direct insert)
  const addMember = useCallback(
    async ({ name, role, avatar, color }) => {
      const trimmedName = (name || '').trim()
      if (!trimmedName) return { ok: false, error: 'name_required' }

      // 1. RPC 호출 시도
      try {
        const { data, error } = await supabase.rpc('add_family_member', {
          p_name: trimmedName,
          p_role: role,
          p_avatar: avatar || null,
          p_color: color || '#3b82f6',
        })

        if (!error && data) {
          if (data.ok) {
            await reload()
            return { ok: true, member: data.member }
          }
          return data
        }

        // RPC 함수가 미반영된 환경인 경우 직접 insert 시도
        if (error && (error.code === '42883' || error.message?.includes('function') || error.message?.includes('does not exist'))) {
          const { error: insertErr } = await supabase.from('members').insert({
            family_id: familyId,
            name: trimmedName,
            role,
            avatar: avatar || null,
            color: color || '#3b82f6',
            stars: 0,
          })
          if (insertErr) return { ok: false, error: insertErr.message }
          await reload()
          return { ok: true }
        }

        return { ok: false, error: error?.message || 'add_failed' }
      } catch (err) {
        return { ok: false, error: err.message || 'network' }
      }
    },
    [familyId, reload]
  )

  // 가족 식구 정보 수정 (RPC 우선, fallback direct update)
  const updateMember = useCallback(
    async (memberId, { name, role, avatar, color }) => {
      const trimmedName = (name || '').trim()
      if (!trimmedName) return { ok: false, error: 'name_required' }

      // 마지막 부모 강등 방지 클라이언트 검증
      const existing = members.find((m) => m.member_id === memberId)
      if (existing?.role === 'parent' && role === 'child') {
        const parentCount = members.filter((m) => m.role === 'parent').length
        if (parentCount <= 1) {
          return { ok: false, error: 'last_parent_cannot_be_child' }
        }
      }

      try {
        const { data, error } = await supabase.rpc('update_family_member', {
          p_member_id: memberId,
          p_name: trimmedName,
          p_role: role,
          p_avatar: avatar || null,
          p_color: color || '#3b82f6',
        })

        if (!error && data) {
          if (data.ok) {
            await reload()
            return { ok: true, member: data.member }
          }
          return data
        }

        // Direct update fallback
        if (error && (error.code === '42883' || error.message?.includes('function') || error.message?.includes('does not exist'))) {
          const { error: updateErr } = await supabase
            .from('members')
            .update({
              name: trimmedName,
              role,
              avatar: avatar || null,
              color: color || '#3b82f6',
            })
            .eq('member_id', memberId)
          if (updateErr) return { ok: false, error: updateErr.message }
          await reload()
          return { ok: true }
        }

        return { ok: false, error: error?.message || 'update_failed' }
      } catch (err) {
        return { ok: false, error: err.message || 'network' }
      }
    },
    [members, reload]
  )

  // 가족 식구 삭제 (RPC 우선, fallback direct delete)
  const deleteMember = useCallback(
    async (memberId) => {
      // 마지막 부모 삭제 방지 클라이언트 검증
      const existing = members.find((m) => m.member_id === memberId)
      if (existing?.role === 'parent') {
        const parentCount = members.filter((m) => m.role === 'parent').length
        if (parentCount <= 1) {
          return { ok: false, error: 'cannot_delete_last_parent' }
        }
      }

      try {
        const { data, error } = await supabase.rpc('delete_family_member', {
          p_member_id: memberId,
        })

        let success = false
        if (!error && data?.ok) {
          success = true
        } else if (error && (error.code === '42883' || error.message?.includes('function') || error.message?.includes('does not exist'))) {
          const { error: delErr } = await supabase.from('members').delete().eq('member_id', memberId)
          if (!delErr) success = true
          else return { ok: false, error: delErr.message }
        } else {
          return { ok: false, error: data?.error || error?.message || 'delete_failed' }
        }

        if (success) {
          // 삭제된 멤버가 현재 부모 인증 대상이면 인증 해제
          if (parentAuth?.memberId === memberId) {
            clearParentAuth()
          }
          // 삭제된 멤버가 현재 활성 사용자면 선택 해제
          if (currentMemberId === memberId) {
            setCurrentMember(null)
          }
          await reload()
          return { ok: true }
        }
        return { ok: false, error: 'delete_failed' }
      } catch (err) {
        return { ok: false, error: err.message || 'network' }
      }
    },
    [members, parentAuth, clearParentAuth, currentMemberId, setCurrentMember, reload]
  )

  const currentMember = useMemo(
    () => members.find((m) => m.member_id === currentMemberId) || null,
    [members, currentMemberId]
  )

  // 저장된 멤버가 더 이상 이 가족에 없으면(삭제됨/다른 가족으로 바뀜) 선택을 비운다.
  useEffect(() => {
    if (loading || loadError) return
    if (currentMemberId && !currentMember) setCurrentMember(null)
  }, [loading, loadError, currentMemberId, currentMember, setCurrentMember])

  const value = useMemo(
    () => ({
      familyId,
      familyName,
      members,
      loading,
      loadError,
      supabase,
      reload,
      createFamily,
      joinFamily,
      resetFamily: clearFamily,
      currentMemberId,
      currentMember,
      setCurrentMember,
      isChild: currentMember?.role === 'child',
      // 역할만 보는 값. 실제 쓰기 권한은 아래 isParentAuthed가 결정한다.
      isParentRole: currentMember?.role === 'parent',
      // 서버가 부모 쓰기를 허용하는 상태인지. 토큰이 없으면 화면에 들어가도 전부 거부된다.
      isParentAuthed: currentMember?.role === 'parent' && activeToken !== null,
      parentAuth,
      parentLogin,
      parentLogout,
      parentPinStatus,
      setParentPin,
      addMember,
      updateMember,
      deleteMember,
    }),
    [
      familyId,
      familyName,
      members,
      loading,
      loadError,
      reload,
      createFamily,
      joinFamily,
      clearFamily,
      currentMemberId,
      currentMember,
      setCurrentMember,
      activeToken,
      parentAuth,
      parentLogin,
      parentLogout,
      parentPinStatus,
      setParentPin,
      addMember,
      updateMember,
      deleteMember,
    ]
  )

  return <FamilyContext.Provider value={value}>{children}</FamilyContext.Provider>
}

export function useFamily() {
  const ctx = useContext(FamilyContext)
  if (!ctx) throw new Error('useFamily must be used within a FamilyProvider')
  return ctx
}
