import { useCallback, useEffect, useMemo, useRef, useState } from 'react'
import { Link } from 'react-router-dom'
import { useFamily } from '../context/FamilyContext'
import { MEMBER_BG_CLASS, colorTokenForMember } from '../lib/memberColors'
import FamilyRewards from '../components/FamilyRewards'
import WordChainGame from '../components/WordChainGame'
import WorldPuzzleGame from '../components/WorldPuzzleGame'
import { characterOf } from '../lib/avatars'
import { allowedHeads, checkWord, lastCharOf, randomSeedWord } from '../lib/wordChain'
import {
  WORLD_LANDMARKS,
  getRandomLandmark,
  getLandmarkById,
  shuffleTiles,
} from '../lib/worldPuzzleData'
import { DEFAULT_SETTINGS, SETTINGS_EVENT, loadSettings } from '../lib/settings'
import { notifyFamily } from '../lib/push'
import {
  GAME_EVENT,
  createSession,
  fetchSession,
  isMyTurn,
  joinSession,
  leaveSession,
  loadSessions,
  purgeStaleSessions,
  pushState,
  removeMyOpenSessions,
  roleOf,
} from '../lib/gameSession'
import {
  CHAT_EVENT,
  POINTS_EVENT,
  familyChannelName,
  isMissingTable,
  isUnknownGameKey,
  loadChat,
  loadPoints,
  TODO_POINT,
  pointsFor,
  recordGameResult,
  sendChat,
} from '../lib/familyRoom'

const GAME_TABS = [
  { key: 'wordchain', label: '끝말잇기', sub: '끝 글자로 이어 말하기', icon: 'ph-chats-circle', bgClass: 'bg-pastel-mint' },
  { key: 'bingo', label: '계산 빙고', sub: '암산으로 한 줄 빙고', icon: 'ph-grid-four', bgClass: 'bg-pastel-sky' },
  { key: 'worldpuzzle', label: '세계여행 퍼즐킹', sub: '세계 명소 사진 맞추기', icon: 'ph-globe-hemisphere-west', bgClass: 'bg-pastel-sky/40' },
  { key: 'updown', label: '숫자 맞히기', sub: '내 숫자 먼저 맞히기', icon: 'ph-arrows-down-up', bgClass: 'bg-tape-yellow/25' },
]

export const GAME_INVITES = {
  wordchain: { key: 'wordchain', label: '끝말잇기', icon: '🎮', tag: '[끝말잇기 초대]', defaultRoom: '끝말잇기 대전' },
  bingo: { key: 'bingo', label: '계산 빙고', icon: '🔢', tag: '[계산 빙고 초대]', defaultRoom: '계산 빙고 대전' },
  worldpuzzle: { key: 'worldpuzzle', label: '세계여행 퍼즐킹', icon: '🧩', tag: '[세계여행 퍼즐킹 초대]', defaultRoom: '퍼즐킹 2인 대결' },
  updown: { key: 'updown', label: '숫자 맞히기', icon: '🎯', tag: '[숫자 맞히기 초대]', defaultRoom: '숫자 맞히기 대전' },
}

export function parseGameInvite(content) {
  if (!content) return null
  for (const [gameKey, info] of Object.entries(GAME_INVITES)) {
    if (content.includes(info.tag)) {
      const sidMatch = content.match(/\[sid:([a-zA-Z0-9_-]+)\]/)
      return {
        gameKey,
        ...info,
        sessionId: sidMatch ? sidMatch[1] : null,
      }
    }
  }
  if (content.includes('끝말잇기') && content.includes('초대')) {
    const sidMatch = content.match(/\[sid:([a-zA-Z0-9_-]+)\]/)
    return {
      gameKey: 'wordchain',
      ...GAME_INVITES.wordchain,
      sessionId: sidMatch ? sidMatch[1] : null,
    }
  }
  return null
}

const BINGO_LINES = [
  [0, 1, 2], [3, 4, 5], [6, 7, 8],
  [0, 3, 6], [1, 4, 7], [2, 5, 8],
  [0, 4, 8], [2, 4, 6],
]

// 한 판이 끝났을 때 결과를 정확히 한 번만 기록하기 위한 식별자.
// winner만 보고 기록하면 리렌더나 StrictMode의 이중 실행에서 같은 판이 두 번 들어간다.
let nextRoundId = 1

function formatChatTime(iso) {
  const t = Date.parse(iso)
  if (Number.isNaN(t)) return ''
  const d = new Date(t)
  const h = d.getHours()
  const period = h < 12 ? '오전' : '오후'
  const h12 = h % 12 || 12
  const m = d.getMinutes()
  return `${period} ${h12}:${m < 10 ? '0' : ''}${m}`
}

// 끝말잇기. 첫 단어는 앱이 낸다(사람이 시작하면 "무슨 말부터?"에서 멈춘다).
// 규칙 판정은 lib/wordChain.js에 있고 사전 검사는 하지 않는다 — 그 경계는 화면에 적었다.
// 번갈아 하는 게임은 어느 쪽이든 선이 유리해서, 판마다 선을 바꾼다(진 사람이 다음 선).
function newWordChainState(firstTurn = 'p1') {
  return {
    roundId: nextRoundId++,
    // { who: 'p1' | 'p2' | 'seed', word }
    words: [{ who: 'seed', word: randomSeedWord() }],
    turn: firstTurn,
    feedback: null,
    endedBy: null,
    winner: null,
  }
}

function shuffle(arr) {
  for (let i = arr.length - 1; i > 0; i--) {
    const j = Math.floor(Math.random() * (i + 1))
    ;[arr[i], arr[j]] = [arr[j], arr[i]]
  }
  return arr
}

function makeBingoBoard() {
  const pool = []
  for (let i = 2; i <= 20; i++) pool.push(i)
  shuffle(pool)
  return pool.slice(0, 9).map((v) => ({ value: v, marked: false }))
}

// 문제는 "지금 차례인 사람의 판에 아직 안 뚫린 칸"에서 거꾸로 만든다.
// 예전에는 2~9끼리 곱해서 문제를 냈는데 판에는 2~20만 있어서, 정답이 어느 판에도
// 없는 문제가 대부분이었다. 그러면 차례를 버리는 것 말고 할 수 있는 게 없다.
function problemForValue(answer) {
  // 곱셈으로 만들 수 있으면(2 이상 두 수의 곱) 곱셈을, 아니면 덧셈을 낸다
  const factors = []
  for (let a = 2; a * a <= answer; a++) {
    if (answer % a === 0 && answer / a >= 2) factors.push([a, answer / a])
  }
  if (factors.length && Math.random() < 0.5) {
    const [a, b] = factors[Math.floor(Math.random() * factors.length)]
    return { text: `${a} × ${b}`, answer }
  }
  const a = 1 + Math.floor(Math.random() * (answer - 1))
  return { text: `${a} + ${answer - a}`, answer }
}

// 한 차례에 문제를 두 개 낸다. 정답이 하나뿐이면 "그 칸을 누른다" 말고 할 게 없어서,
// 칸이 뚫리는 순서가 완전한 무작위 순열이 되고 승부가 전부 운이었다(시뮬레이션에서
// 선공 승률 65%). 두 문제 중 하나를 골라 풀게 하면, 내 줄에 필요한 칸을 스스로 고른다.
function bingoProblemsFor(board) {
  const open = board.filter((c) => !c.marked)
  const pool = (open.length ? open : board).map((c) => c.value)
  return shuffle(pool).slice(0, 2).map(problemForValue)
}

function checkBingoWin(board) {
  return BINGO_LINES.some((line) => line.every((i) => board[i].marked))
}

// 빙고도 선공이 유리하다(먼저 한 칸을 앞서간다). 판마다 선을 바꿔 상쇄한다.
function newBingoState(firstTurn = 'p1') {
  const boards = { p1: makeBingoBoard(), p2: makeBingoBoard() }
  return {
    roundId: nextRoundId++,
    boards,
    turn: firstTurn,
    winner: null,
    problems: bingoProblemsFor(boards[firstTurn]),
    feedback: null,
  }
}

// 세계여행 퍼즐킹. 전 세계 랜드마크 사진을 3x3 퍼즐 조각으로 나눠 맞추는 게임.
// 1인 모드(혼자 자유롭게 맞추기)와 2인 대결 모드(각자 완성 후 이동 횟수 경쟁) 지원.
function newWorldPuzzleState(firstTurn = 'p1', destinationId = null, mode = 'solo') {
  const landmark = destinationId ? getLandmarkById(destinationId) : getRandomLandmark()
  const tiles = shuffleTiles(3)
  return {
    roundId: nextRoundId++,
    destinationId: landmark.id,
    gridSize: 3,
    tiles: [...tiles],
    moves: 0,
    turn: firstTurn,
    winner: null,
    mode,
    battleStage: 'p1',
    p1Result: null,
    p2Result: null,
    hintUsed: false,
    initialTiles: [...tiles],
    p1: { tiles: [...tiles], moves: 0, completed: false, time: 0, hintUsed: false },
    p2: { tiles: [...tiles], moves: 0, completed: false, time: 0, hintUsed: false },
  }
}

const UPDOWN_MIN = 1
const UPDOWN_MAX = 100

function randomSecret() {
  return UPDOWN_MIN + Math.floor(Math.random() * (UPDOWN_MAX - UPDOWN_MIN + 1))
}

// 예전에는 두 사람이 '같은' 숫자 하나를 번갈아 맞혔다. 그러면 남은 범위의 가운데를
// 부르는 것 말고 할 게 없고, 범위가 몇 번째 차례에 1로 줄어드는지가 처음부터 정해져
// 있어서 승자도 사실상 정해진 게임이었다. 각자 자기 숫자를 맞히는 경주로 바꾸면,
// 같은 방식으로 좁혀도 어느 쪽 숫자가 먼저 걸리는지가 판마다 달라진다.
// 첫 차례가 유리하다(같은 방식으로 좁혀도 한 번 먼저 부른다). 판마다 선을 바꿔서
// 여러 판을 하면 그 이득이 상쇄되게 한다 — 진 사람이 다음 판의 선이다.
function newUpdownState(firstTurn = 'p1') {
  return {
    roundId: nextRoundId++,
    // 한 기기에서 번갈아 할 때는 정답을 상태에 두는 것 이상으로 숨길 방법이 없다.
    // 화면에 그리지 않는 선까지가 한계다.
    secrets: { p1: randomSecret(), p2: randomSecret() },
    ranges: { p1: { low: UPDOWN_MIN, high: UPDOWN_MAX }, p2: { low: UPDOWN_MIN, high: UPDOWN_MAX } },
    history: [],
    turn: firstTurn,
    winner: null,
  }
}

function FamilyRoomScreen() {
  const { supabase, familyId, members, currentMemberId } = useFamily()

  const [messages, setMessages] = useState([])
  const [chatLoading, setChatLoading] = useState(true)
  const [chatSenderId, setChatSenderId] = useState('')
  const [chatInput, setChatInput] = useState('')
  const [sending, setSending] = useState(false)
  const [onlineIds, setOnlineIds] = useState([])
  const [errorMsg, setErrorMsg] = useState('')
  const [needsMigration, setNeedsMigration] = useState(false)
  const chatLogRef = useRef(null)
  const channelRef = useRef(null)
  const [activeJoinSessionId, setActiveJoinSessionId] = useState(null)
  const [inviteModalGame, setInviteModalGame] = useState(null) // 초대 모달 열린 게임 키
  const [selectedInviteTarget, setSelectedInviteTarget] = useState('') // 초대 대상 멤버 ID (빈 문자열이면 전체 가족)
  const [inviteError, setInviteError] = useState('') // 초대 모달 전용 에러 메시지
  const [inviteSending, setInviteSending] = useState(false) // 초대장 전송 중 로딩 상태
  const effectiveMemberId = currentMemberId || members[0]?.member_id

  const [points, setPoints] = useState(null)
  // 할일 1개가 몇 점인지는 가족이 정한다(migration_21). 기본은 10p.
  const [todoPoint, setTodoPoint] = useState(DEFAULT_SETTINGS.todo_point)

  const [player1Id, setPlayer1Id] = useState('')
  const [player2Id, setPlayer2Id] = useState('')
  const [activeGame, setActiveGame] = useState('wordchain')

  const [chain, setChain] = useState(newWordChainState)
  const [bingo, setBingo] = useState(newBingoState)
  const [puzzle, setPuzzle] = useState(newWorldPuzzleState)
  const puzzleRef = useRef(puzzle)
  useEffect(() => {
    puzzleRef.current = puzzle
  }, [puzzle])
  const [updown, setUpdown] = useState(newUpdownState)
  const [updownGuess, setUpdownGuess] = useState('')

  // 원격 대전. null이면 예전처럼 한 기기에서 번갈아 한다.
  const [session, setSession] = useState(null)
  const [sessions, setSessions] = useState([])
  const [remoteMsg, setRemoteMsg] = useState('')
  const [remoteBusy, setRemoteBusy] = useState(false)
  // 서버와 마지막으로 맞춘 판의 서명. 없으면 두 기기가 서로 밀어내며 무한히 돈다.
  // 플래그(불리언) 하나로는 부족했다 — 올린 뒤 돌아온 행의 state는 내용이 같아도
  // 새 객체라, 참조 비교로는 "안 바뀌었다"를 알 수 없어 올리기가 끝없이 되풀이됐다.
  // 그게 원격 대전이 느리고 자주 실패했던 이유다.
  const lastSyncedRef = useRef(null)
  // 채널 구독은 한 번만 만들어지므로, 콜백이 최신 값을 보게 ref로 들고 있는다.
  const sessionRef = useRef(null)
  const applySessionRef = useRef(null)
  const refreshSessionsRef = useRef(null)

  const recordedRounds = useRef(new Set())

  const memberName = useCallback(
    (id) => members.find((m) => m.member_id === id)?.name || '가족',
    [members]
  )

  // 선수/발신자 기본값은 실제 구성원에서 고른다. 예전에는 하준·서아·서연·민준이
  // 화면에 박혀 있어서, 누가 이겨도 저장할 member_id가 없었다.
  useEffect(() => {
    if (!members.length) return
    // 발신자는 고르는 값이 아니라 지금 앱을 쓰는 사람이다
    setChatSenderId(currentMemberId || members[0].member_id)
    setPlayer1Id((prev) => (members.some((m) => m.member_id === prev) ? prev : members[0].member_id))
    setPlayer2Id((prev) =>
      members.some((m) => m.member_id === prev) ? prev : (members[1] || members[0]).member_id
    )
  }, [members, currentMemberId])

  // 대시보드 가족 대화 로그창 스마트 자동 스크롤 관리
  const isNearBottomRef = useRef(true)
  const [showScrollBottomBtn, setShowScrollBottomBtn] = useState(false)

  const scrollToBottom = useCallback((behavior = 'smooth') => {
    if (!chatLogRef.current) return
    const el = chatLogRef.current
    // 1차: requestAnimationFrame으로 렌더링 직후 부드러운 스크롤
    requestAnimationFrame(() => {
      if (!el) return
      el.scrollTo({
        top: el.scrollHeight,
        behavior,
      })
      // 2차: 이미지·초대장 등 리플로우/레이아웃 지연 완료 후 높이 재측정 보정
      setTimeout(() => {
        if (el) {
          el.scrollTop = el.scrollHeight
        }
      }, 70)
    })
  }, [])

  // 사용자의 스크롤 위치 감지: 바닥에서 80px 이내면 '맨 아래 보고 있음'으로 판단
  const handleChatScroll = useCallback(() => {
    if (!chatLogRef.current) return
    const { scrollTop, scrollHeight, clientHeight } = chatLogRef.current
    const distanceToBottom = scrollHeight - scrollTop - clientHeight
    const nearBottom = distanceToBottom <= 80
    isNearBottomRef.current = nearBottom
    // 위로 스크롤해서 이전 대화를 보는 중일 때 최신 대화 보기 버튼 노출
    setShowScrollBottomBtn(!nearBottom && messages.length > 2)
  }, [messages.length])

  // 메시지 목록 갱신 또는 초기 로딩 완료 시 자동 스크롤
  useEffect(() => {
    if (chatLoading) return
    if (isNearBottomRef.current) {
      scrollToBottom(messages.length <= 1 ? 'auto' : 'smooth')
    }
  }, [messages, chatLoading, scrollToBottom])



  // 초기 로드 — 대화 기록과 지금까지 쌓인 포인트
  useEffect(() => {
    if (!familyId) return
    let alive = true
    ;(async () => {
      // 설정이 아직 안 왔으면 기본 배점으로 먼저 그린다. 값이 도착하면 위의
      // pointsPrimed 효과가 다시 계산한다.
      const [chat, pts] = await Promise.all([loadChat(supabase), loadPoints(supabase, todoPoint)])
      if (!alive) return
      if (chat.error || pts.error) {
        if (isMissingTable(chat.error || pts.error)) setNeedsMigration(true)
        else setErrorMsg('아지트를 불러오지 못했어요.')
        setChatLoading(false)
        return
      }
      setMessages(chat.data)
      setPoints(pts.data)
      setChatLoading(false)
    })()
    return () => {
      alive = false
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [supabase, familyId])

  // 할일 점수는 완료 상태에서 계산하므로, 할일이 바뀌면 여기서도 다시 읽어야 한다.
  const refreshPoints = useCallback(async () => {
    const pts = await loadPoints(supabase, todoPoint)
    if (!pts.error) setPoints(pts.data)
  }, [supabase, todoPoint])

  // 배점이 바뀌면 지금 보이는 총점도 함께 바뀌어야 한다.
  useEffect(() => {
    if (!familyId) return
    let alive = true
    const read = async () => {
      const res = await loadSettings(supabase)
      if (alive) setTodoPoint(res.data.todo_point)
    }
    read()
    window.addEventListener(SETTINGS_EVENT, read)
    return () => {
      alive = false
      window.removeEventListener(SETTINGS_EVENT, read)
    }
  }, [supabase, familyId])

  // 배점이 바뀌면 총점을 다시 센다. 첫 실행은 위의 초기 로드가 이미 했으므로 건너뛴다 —
  // 안 건너뛰면 화면을 열 때마다 같은 계산이 두 번 나간다.
  const pointsPrimed = useRef(false)
  useEffect(() => {
    if (!pointsPrimed.current) {
      pointsPrimed.current = true
      return
    }
    refreshPoints()
  }, [refreshPoints])

  useEffect(() => {
    window.addEventListener('kinship:change', refreshPoints)
    window.addEventListener('kinship:points', refreshPoints)
    // 다른 화면에서 할일을 체크하고 이 탭으로 돌아왔을 때도 맞아야 한다
    document.addEventListener('visibilitychange', refreshPoints)
    return () => {
      window.removeEventListener('kinship:change', refreshPoints)
      window.removeEventListener('kinship:points', refreshPoints)
      document.removeEventListener('visibilitychange', refreshPoints)
    }
  }, [refreshPoints])


  // Realtime — 같은 가족 채널에 붙어 메시지·포인트를 주고받고, 누가 접속해 있는지 본다
  useEffect(() => {
    if (!familyId || !currentMemberId) return

    const channel = supabase.channel(familyChannelName(familyId), {
      config: { presence: { key: currentMemberId } },
    })
    channelRef.current = channel

    channel
      .on('broadcast', { event: CHAT_EVENT }, ({ payload }) => {
        // 보낸 쪽은 INSERT 응답으로 이미 넣었으므로 중복을 막는다
        setMessages((prev) =>
          prev.some((m) => m.message_id === payload.message_id) ? prev : [...prev, payload]
        )
      })
      .on('broadcast', { event: POINTS_EVENT }, ({ payload }) => {
        const gained = payload.points || 0
        setPoints((prev) => (prev === null ? prev : { ...prev, total: prev.total + gained, game: prev.game + gained }))
      })
      .on('broadcast', { event: GAME_EVENT }, async ({ payload }) => {
        // 판이 바뀌었다는 신호만 오고 내용은 DB에서 읽는다. 브로드캐스트는 순서를
        // 보장하지 않아서, 판 자체를 실어 보내면 오래된 판이 새 판을 덮을 수 있다.
        refreshSessionsRef.current?.()
        const active = sessionRef.current
        if (!active || active.session_id !== payload.sessionId) return
        const { data } = await fetchSession(supabase, payload.sessionId)
        if (data) applySessionRef.current?.(data)
        else setSession(null)
      })
      .on('broadcast', { event: 'game:invite' }, ({ payload }) => {
        console.log('[FamilyRoom Screen] 실시간 게임 초대 수신 (우리가족 톡방으로 입장 가능):', payload)
      })
      .on('broadcast', { event: 'game:leave' }, ({ payload }) => {
        console.log('[FamilyRoom Screen] 실시간 게임 퇴장 수신:', payload)
      })
      .on('presence', { event: 'sync' }, () => {
        setOnlineIds(Object.keys(channel.presenceState()))
      })
      .subscribe((status) => {
        if (status === 'SUBSCRIBED') channel.track({ member_id: currentMemberId })
      })

    return () => {
      channelRef.current = null
      supabase.removeChannel(channel)
    }
  }, [supabase, familyId, currentMemberId])

  async function handleChatSubmit(e) {
    e.preventDefault()
    const content = chatInput.trim()
    if (!content || sending || !chatSenderId) return
    setSending(true)
    const { data, error } = await sendChat(supabase, {
      familyId,
      memberId: chatSenderId,
      senderName: memberName(chatSenderId),
      content,
    })
    setSending(false)
    if (error) {
      if (isMissingTable(error)) setNeedsMigration(true)
      else setErrorMsg('메시지를 보내지 못했어요.')
      return
    }
    setErrorMsg('')
    setChatInput('')
    setMessages((prev) => [...prev, data])
    // 본인이 메시지를 보낸 직후에는 무조건 맨 아래로 부드럽게 스크롤
    isNearBottomRef.current = true
    setShowScrollBottomBtn(false)
    scrollToBottom('smooth')

    channelRef.current?.send({ type: 'broadcast', event: CHAT_EVENT, payload: data })
    // 앱을 닫아둔 가족은 Broadcast로는 알 수 없다. 휴대폰 알림창은 푸시로만 뜬다.
    notifyFamily({ familyId, senderName: memberName(chatSenderId), excludeMemberId: chatSenderId })
  }

  // 한 판이 끝나면 결과를 남긴다. 이게 "가족 포인트"의 유일한 근거다.
  const finishRound = useCallback(
    async (gameKey, roundId, winnerKey) => {
      if (!familyId || recordedRounds.current.has(roundId)) return
      // 원격 대전은 두 기기가 같은 판을 보고 있어서, 둘 다 기록하면 포인트가 두 번 쌓인다.
      // 방을 만든 쪽에서만 남긴다.
      if (session && roleOf(session, currentMemberId) !== 'p1') return
      recordedRounds.current.add(roundId)

      const isDraw = winnerKey === 'draw'
      const oneId = session ? session.p1_member_id : player1Id
      const twoId = session ? session.p2_member_id : player2Id
      const winnerId = isDraw ? null : winnerKey === 'p1' ? oneId : twoId
      const opponentId = isDraw ? twoId : winnerKey === 'p1' ? twoId : oneId

      const { error } = await recordGameResult(supabase, {
        familyId,
        gameKey,
        winnerId,
        opponentId,
        isDraw,
      })
      if (error) {
        // 실패한 판은 다시 시도할 수 있게 표시를 되돌린다
        recordedRounds.current.delete(roundId)
        if (isUnknownGameKey(error))
          setErrorMsg('이 게임의 결과는 migration_17을 실행한 뒤에 저장돼요. 지금 판은 포인트에 잡히지 않아요.')
        else if (isMissingTable(error)) setNeedsMigration(true)
        else setErrorMsg('게임 결과를 저장하지 못했어요.')
        return
      }
      const gained = pointsFor(isDraw)
      setPoints((prev) => (prev === null ? prev : { ...prev, total: prev.total + gained, game: prev.game + gained }))
      channelRef.current?.send({ type: 'broadcast', event: POINTS_EVENT, payload: { points: gained } })
    },
    [supabase, familyId, player1Id, player2Id, session, currentMemberId]
  )

  useEffect(() => {
    if (chain.winner) finishRound('wordchain', chain.roundId, chain.winner)
  }, [chain.winner, chain.roundId, finishRound])

  useEffect(() => {
    if (bingo.winner) finishRound('bingo', bingo.roundId, bingo.winner)
  }, [bingo.winner, bingo.roundId, finishRound])

  useEffect(() => {
    if (puzzle.winner) finishRound('worldpuzzle', puzzle.roundId, puzzle.winner)
  }, [puzzle.winner, puzzle.roundId, finishRound])

  useEffect(() => {
    if (updown.winner) finishRound('updown', updown.roundId, updown.winner)
  }, [updown.winner, updown.roundId, finishRound])

  const stateFor = useCallback(
    (key) => (key === 'wordchain' ? chain : key === 'bingo' ? bingo : key === 'worldpuzzle' ? puzzle : updown),
    [chain, bingo, puzzle, updown]
  )

  const setStateFor = useCallback((key, value) => {
    if (key === 'wordchain') setChain(value)
    else if (key === 'bingo') setBingo(value)
    else if (key === 'worldpuzzle') setPuzzle(value)
    else setUpdown(value)
  }, [])

  function newStateFor(key) {
    if (key === 'wordchain') return newWordChainState()
    if (key === 'bingo') return newBingoState()
    if (key === 'worldpuzzle') return newWorldPuzzleState('p1', null, 'battle')
    return newUpdownState()
  }

  const refreshSessions = useCallback(async () => {
    const res = await loadSessions(supabase)
    if (res.error) {
      if (isMissingTable(res.error)) setRemoteMsg('원격 대전은 migration_16을 실행한 뒤에 쓸 수 있어요.')
      return
    }
    setSessions(res.data)
  }, [supabase])

  useEffect(() => {
    if (!familyId) return
    purgeStaleSessions(supabase).then(refreshSessions)
  }, [familyId, supabase, refreshSessions])

  // 상대가 둔 판을 받아 그대로 반영한다. 규칙은 이미 상대 화면에서 적용된 뒤라
  // 여기서는 판을 다시 계산하지 않는다.
  const applySession = useCallback(
    (row) => {
      if (!row) return
      setSession(row)
      setActiveGame(row.game_key)

      // 세계여행 퍼즐킹은 각자의 창에서 독립적으로 맞추는 대결이므로,
      // 상대방이 보낸 판에서 내 역할(myRole)의 타일과 진행 상황은 로컬 최신값을 보존한다.
      if (row.game_key === 'worldpuzzle' && row.state) {
        const myRole = roleOf(row, currentMemberId)
        if (myRole === 'p1' || myRole === 'p2') {
          const oppRole = myRole === 'p1' ? 'p2' : 'p1'
          const localPuzzle = puzzleRef.current
          const mergedState = {
            ...row.state,
            [myRole]: localPuzzle?.[myRole] || row.state[myRole],
            [oppRole]: row.state[oppRole] || localPuzzle?.[oppRole],
            // 화면의 activeTiles 계산을 위해 내 로컬 타일 우선 보존
            tiles: localPuzzle?.[myRole]?.tiles || localPuzzle?.tiles || row.state[myRole]?.tiles,
          }
          setPuzzle(mergedState)
          lastSyncedRef.current = JSON.stringify(mergedState)
          return
        }
      }

      lastSyncedRef.current = JSON.stringify(row.state)
      setStateFor(row.game_key, row.state)
    },
    [setStateFor, currentMemberId]
  )

  async function startRemote(gameKey, targetMemberId = null) {
    // 에러/로딩 초기화
    setInviteError('')
    if (!effectiveMemberId) {
      setInviteError('먼저 홈에서 누구인지 선택한 뒤 이용해주세요.')
      return
    }
    if (!familyId) {
      setInviteError('가족 정보를 불러오지 못했어요. 잠시 후 다시 시도해주세요.')
      return
    }
    setInviteSending(true)
    setRemoteBusy(true)
    try {
      // 방 만들기를 여러 번 누르면 빈 방이 줄줄이 남는다. 내 빈 방은 하나만 둔다.
      await removeMyOpenSessions(supabase, effectiveMemberId)
      const state = newStateFor(gameKey)
      const { data, error } = await createSession(supabase, {
        familyId,
        gameKey,
        memberId: effectiveMemberId,
        state,
      })
      if (error) {
        const msg = isUnknownGameKey(error)
          ? `'${gameKey}' 게임이 DB에 등록되지 않았어요. Supabase SQL Editor에서 최신 migration을 실행해주세요.`
          : isMissingTable(error)
            ? '원격 대전은 migration_16을 실행한 뒤에 쓸 수 있어요.'
            : `방을 만들지 못했어요. (${error.message || error.code || '알 수 없는 오류'})`
        setInviteError(msg)
        setRemoteMsg(msg)
        return
      }
      if (!data) {
        setInviteError('세션 데이터를 받지 못했어요. 다시 시도해주세요.')
        return
      }

      setRemoteMsg('')
      setInviteError('')
      applySession(data)
      setInviteModalGame(null)

      const info = GAME_INVITES[gameKey] || { label: '미니게임', icon: '🎮', tag: `[${gameKey} 초대]`, defaultRoom: '대전' }
      const currentMember = members.find((m) => m.member_id === effectiveMemberId) || { name: '가족' }
      const targetMember = members.find((m) => m.member_id === targetMemberId)
      const targetName = targetMember ? targetMember.name : '가족 모두'
      const targetIds = targetMemberId ? [targetMemberId] : members.map((m) => m.member_id).filter((id) => id !== effectiveMemberId)
      const roomName = `${currentMember.name}님의 ${info.defaultRoom}`

      // 1. 가족 단체 톡방(chat_messages)에 게임 대전 초대 메시지 등록
      const inviteChatContent = `${info.icon} ${info.tag} '${roomName}' 방으로 초대합니다! (초대 대상: ${targetName}) [sid:${data.session_id}]`
      const chatRes = await sendChat(supabase, {
        familyId,
        memberId: effectiveMemberId,
        senderName: currentMember.name,
        content: inviteChatContent,
      })
      if (!chatRes.error && chatRes.data) {
        setMessages((prev) => [...prev, chatRes.data])
        channelRef.current?.send({
          type: 'broadcast',
          event: CHAT_EVENT,
          payload: chatRes.data,
        })
      }

      // 2. 실시간 가족 초대 알림 브로드캐스트 (game:invite)
      channelRef.current?.send({
        type: 'broadcast',
        event: 'game:invite',
        payload: {
          sessionId: data.session_id,
          gameKey,
          roomName,
          hostId: effectiveMemberId,
          hostName: currentMember.name,
          hostAvatar: characterOf(currentMember) || '👑',
          invitedMemberIds: targetIds,
        },
      })

      // 3. 게임 세션 알림 브로드캐스트
      channelRef.current?.send({ type: 'broadcast', event: GAME_EVENT, payload: { sessionId: data.session_id } })

      // 4. 모바일 푸시 알림
      notifyFamily({
        familyId,
        senderName: currentMember.name,
        excludeMemberId: effectiveMemberId,
        title: `💌 ${currentMember.name}님이 ${info.label} 대전으로 초대했어요!`,
        body: `'${roomName}' 방이 열렸어요. 함께 대결해보세요!`,
      })

      refreshSessions()
    } catch (e) {
      setInviteError(`예상치 못한 오류가 발생했어요. (${e?.message || '알 수 없는 오류'})`)
    } finally {
      setRemoteBusy(false)
      setInviteSending(false)
    }
  }

  async function joinRemote(row) {
    setRemoteBusy(true)
    const { data, error } = await joinSession(supabase, row, effectiveMemberId)
    setRemoteBusy(false)
    if (error || !data) {
      setRemoteMsg('이미 다른 사람이 들어간 방이에요.')
      refreshSessions()
      return
    }
    setRemoteMsg('')
    applySession(data)
    channelRef.current?.send({ type: 'broadcast', event: GAME_EVENT, payload: { sessionId: data.session_id } })
  }

  async function exitRemote() {
    if (!session) return
    const role = roleOf(session, currentMemberId)
    // 방을 만든 사람이 나가면 판 자체가 없어진다. 참가자만 나가면 방은 남는다.
    if (role === 'p1') await leaveSession(supabase, session.session_id)
    const id = session.session_id
    setSession(null)
    channelRef.current?.send({ type: 'broadcast', event: GAME_EVENT, payload: { sessionId: id } })
    refreshSessions()
  }

  // 내 화면에서 판이 바뀌면 서버에 올리고 상대에게 알린다.
  useEffect(() => {
    if (!session) return
    const local = stateFor(session.game_key)
    if (!local) return
    const signature = JSON.stringify(local)
    // 방금 올렸거나 방금 받은 판과 내용이 같으면 아무 일도 없었다는 뜻이다.
    if (signature === lastSyncedRef.current) return
    lastSyncedRef.current = signature
    const sessionId = session.session_id
    let alive = true
    ;(async () => {
      const { data, error } = await pushState(supabase, sessionId, {
        state: local,
        turn: local.turn,
        winner: local.winner,
      })
      if (!alive) return
      if (error || !data) {
        // 못 올렸으면 서명을 되돌려, 다음 수를 둘 때 이 판까지 다시 올라가게 한다.
        lastSyncedRef.current = null
        setRemoteMsg('판을 상대에게 보내지 못했어요. 인터넷을 확인하고 한 번 더 두어보세요.')
        return
      }
      setRemoteMsg('')
      setSession(data)
      channelRef.current?.send({ type: 'broadcast', event: GAME_EVENT, payload: { sessionId } })
    })()
    return () => {
      alive = false
    }
  }, [chain, bingo, puzzle, updown, session, supabase, stateFor])

  useEffect(() => {
    sessionRef.current = session
    applySessionRef.current = applySession
    refreshSessionsRef.current = refreshSessions
  }, [session, applySession, refreshSessions])

  const myTurn = !session || isMyTurn(session, currentMemberId)
  const remoteRole = roleOf(session, currentMemberId)

  function handleBingoClick(owner, idx) {
    setBingo((prev) => {
      if (prev.winner || owner !== prev.turn) return prev
      const board = prev.boards[owner]
      const cell = board[idx]
      if (cell.marked) return prev

      // 두 문제 중 어느 쪽을 풀었는지는 누른 칸이 말해준다
      const solved = prev.problems.find((q) => q.answer === cell.value)
      const correct = Boolean(solved)
      // 오답에 아무 반응이 없으면 "눌렀는데 왜 안 되지"가 된다. 맞았는지 틀렸는지는
      // 알려주되, 틀리면 차례는 넘어간다.
      const newBoard = correct ? board.map((c, i) => (i === idx ? { ...c, marked: true } : c)) : board
      const boards = { ...prev.boards, [owner]: newBoard }
      const winner = correct && checkBingoWin(newBoard) ? owner : null
      const next = owner === 'p1' ? 'p2' : 'p1'
      return {
        ...prev,
        boards,
        winner,
        feedback: correct
          ? { who: owner, ok: true, value: cell.value, text: solved.text }
          : { who: owner, ok: false, value: cell.value, answers: prev.problems.map((q) => q.answer) },
        turn: winner ? prev.turn : next,
        problems: winner ? prev.problems : bingoProblemsFor(boards[next]),
      }
    })
  }



  function handleUpdownGuess(e) {
    e.preventDefault()
    const n = Number.parseInt(updownGuess, 10)
    if (!Number.isInteger(n)) return
    setUpdown((prev) => {
      const who = prev.turn
      const range = prev.ranges[who]
      // 범위 밖 숫자는 이미 답이 아닌 게 밝혀진 값이라, 차례를 넘기지 않고 무시한다
      if (prev.winner || n < range.low || n > range.high) return prev
      const secret = prev.secrets[who]
      if (n === secret) {
        return { ...prev, history: [...prev.history, { who, n, hint: 'hit' }], winner: who }
      }
      const tooLow = n < secret
      return {
        ...prev,
        ranges: {
          ...prev.ranges,
          [who]: { low: tooLow ? n + 1 : range.low, high: tooLow ? range.high : n - 1 },
        },
        history: [...prev.history, { who, n, hint: tooLow ? 'up' : 'down' }],
        turn: who === 'p1' ? 'p2' : 'p1',
      }
    })
    setUpdownGuess('')
  }

  function resetUpdown() {
    setUpdown((prev) => newUpdownState(prev.winner === 'p1' ? 'p2' : 'p1'))
    setUpdownGuess('')
  }

  // 원격 대전 중에는 선수가 세션에 박혀 있다. 화면의 선수 선택은 같은 기기에서
  // 번갈아 할 때만 쓰인다.
  const player1 = memberName(session ? session.p1_member_id : player1Id)
  const player2 = session
    ? session.p2_member_id
      ? memberName(session.p2_member_id)
      : '대기 중'
    : memberName(player2Id)
  // 내가 낄 수 있는 방만. 내가 이미 그 방의 선수면 '다시 열기'(새로고침으로 화면 상태를
  // 잃었을 때 돌아가는 길), 아직 상대가 없으면 '참가하기'. 남들끼리 하는 판은 감춘다.
  // 내가 만든 방에 내가 참가하면 p1·p2가 같은 사람이 되어 혼자 두 쪽을 두게 된다.
  const myRooms = sessions.filter(
    (row) => roleOf(row, currentMemberId) || !row.p2_member_id
  )

  // 지금 숫자를 부를 사람의 범위. 원격이면 항상 차례인 쪽이 곧 나다.
  const updownRange = updown.ranges[updown.turn]

  const activeState =
    activeGame === 'wordchain' ? chain : activeGame === 'bingo' ? bingo : activeGame === 'worldpuzzle' ? puzzle : updown

  const onlineMembers = useMemo(
    () => members.filter((m) => onlineIds.includes(m.member_id)),
    [members, onlineIds]
  )

  return (
    <>
      <div className="flex items-center justify-between mb-4">
        <Link to="/" className="w-10 h-10 rounded-full flex items-center justify-center active:scale-90 transition duration-150" aria-label="처음으로">
          <i className="ph-bold ph-caret-left text-xl text-foreground-muted" aria-hidden="true"></i>
        </Link>
        <div className="w-10"></div>
      </div>

      <div className="bg-surface border border-border rounded-md px-4 py-3 mb-6 shadow-soft">
        <p className="font-display font-bold text-[15px] text-secondary flex items-center gap-2">
          <i className="ph-duotone ph-house-line text-lg" aria-hidden="true"></i>가족 아지트 (채팅 &amp; 게임)
        </p>
        <p className="text-foreground-muted text-[13px] leading-[18px] mt-1">부모님이 잠깐 자리를 비워도 가족끼리 대화하고 같이 놀 수 있어요.</p>
      </div>

      {needsMigration && (
        <div className="bg-destructive/10 border border-destructive rounded-md px-4 py-3 mb-4">
          <p className="text-[13px] text-destructive leading-[19px]">
            아지트 테이블이 아직 없어요. Supabase SQL Editor에서 <strong>migration_05_family_room.sql</strong>을 실행해주세요.
          </p>
        </div>
      )}
      {errorMsg && !needsMigration && <p className="text-[13px] text-destructive mb-4">{errorMsg}</p>}

      <div className="relative bg-surface border-2 border-foreground rounded-md shadow-sticker p-card-padding mb-6">
        <span className="absolute -top-2 right-4 w-11 h-4 bg-tape-pink/90 rotate-[5deg] rounded-sm" aria-hidden="true"></span>
        <div className="flex items-center justify-between mb-3">
          <p className="font-display font-bold text-[15px] flex items-center gap-2">
            <i className="ph-duotone ph-chats-circle text-xl text-primary"></i>우리 가족 톡
          </p>
          {/* 접속 중인 사람만 진하게 — Presence로 실제 상태를 보여준다 */}
          <div className="flex items-center -space-x-2">
            {members.slice(0, 4).map((m) => {
              const online = onlineIds.includes(m.member_id)
              return (
                <span
                  key={m.member_id}
                  title={`${m.name}${online ? ' · 접속 중' : ''}`}
                  className={`w-7 h-7 rounded-full ${MEMBER_BG_CLASS[colorTokenForMember(members, m.member_id)]} ring-2 ring-surface shadow-soft flex items-center justify-center text-[14px] ${
                    online ? '' : 'opacity-35 grayscale'
                  }`}
                >
                  <span aria-hidden="true">{characterOf(m)}</span>
                </span>
              )
            })}
          </div>
        </div>
        <div className="flex items-center justify-between gap-2 mb-3">
          <p className="text-[12px] text-foreground-muted min-w-0">
            {onlineMembers.length > 0
              ? `지금 ${onlineMembers.map((m) => m.name).join(', ')} 접속 중`
              : '지금 접속 중인 가족이 없어요'}
          </p>
        </div>
        <div className="border-t border-dashed border-border mb-3" aria-hidden="true"></div>
        {/* 지워지는 규칙을 적어두지 않으면 "어제 얘기가 왜 없지"가 된다 */}
        <p className="text-[11px] text-foreground-muted mb-2">대화는 7일이 지나면 자동으로 지워져요.</p>
        <div className="relative">
          <div
            ref={chatLogRef}
            onScroll={handleChatScroll}
            className="flex flex-col gap-3 max-h-64 overflow-y-auto mb-3 pr-1 scroll-smooth"
          >
            {chatLoading ? (
              <p className="text-foreground-muted text-[14px]">대화를 불러오는 중...</p>
            ) : messages.length === 0 ? (
              <p className="text-foreground-muted text-[14px]">아직 대화가 없어요. 먼저 말을 걸어보세요.</p>
            ) : (
              messages.map((m) => {
                const time = formatChatTime(m.created_at)
                const token = colorTokenForMember(members, m.member_id)
                return (
                  <div key={m.message_id} className="flex items-start gap-2">
                    <span
                      className={`w-7 h-7 rounded-full ${MEMBER_BG_CLASS[token]} ring-2 ring-surface shadow-soft flex items-center justify-center text-[14px] shrink-0`}
                    >
                      <span aria-hidden="true">
                        {characterOf(members.find((x) => x.member_id === m.member_id)) }
                      </span>
                    </span>
                    <div className="flex-1 min-w-0">
                      <p className="text-[12px] font-display font-bold text-foreground-muted mb-1">{m.sender_name}</p>
                      <div className="inline-block bg-tape-yellow/70 rounded-lg rounded-tl-none px-3 py-2 max-w-full">
                        <p className="text-[14px] leading-[20px] text-foreground break-words">
                          {m.content?.replace(/\s*\[sid:[^\]]+\]/, '')}
                        </p>
                      </div>
                      {(() => {
                        const invite = parseGameInvite(m.content)
                        if (!invite) return null
                        const isMyInvite = m.member_id === currentMemberId
                        return (
                          <div className="mt-2 p-2.5 bg-surface border-2 border-primary/40 rounded-xl flex flex-col sm:flex-row sm:items-center justify-between gap-2.5 shadow-xs animate-pop">
                            <div className="flex items-center gap-2 min-w-0">
                              <span className="text-xl shrink-0">{invite.icon}</span>
                              <div className="min-w-0">
                                <p className="text-xs font-display font-black text-primary truncate">
                                  {invite.label} 대전 초대장 {isMyInvite && <span className="text-foreground-muted font-normal">(내가 보냄)</span>}
                                </p>
                                <p className="text-[11px] text-foreground-muted truncate">
                                  {isMyInvite ? '가족 멤버가 수락하면 자동으로 시작됩니다.' : `${invite.defaultRoom}에 초대받았어요!`}
                                </p>
                              </div>
                            </div>

                            {isMyInvite ? (
                              <div className="flex items-center gap-1.5 shrink-0 self-end sm:self-auto">
                                <span className="px-2.5 py-1 bg-surface-muted text-foreground-muted font-display font-bold text-[11px] rounded-lg border border-border flex items-center gap-1.5">
                                  <span className="w-2 h-2 rounded-full bg-amber-500 animate-pulse"></span>
                                  가족 수락 대기 중
                                </span>
                                <button
                                  type="button"
                                  onClick={() => {
                                    setActiveGame(invite.gameKey)
                                    setTimeout(() => {
                                      const gameEl = document.getElementById('family-game-zone')
                                      if (gameEl) gameEl.scrollIntoView({ behavior: 'smooth', block: 'start' })
                                      else window.scrollTo({ top: 800, behavior: 'smooth' })
                                    }, 100)
                                  }}
                                  className="px-2.5 py-1 bg-surface border border-foreground/30 text-foreground font-display font-bold text-[11px] rounded-lg active:scale-95 transition"
                                >
                                  대기실 가기
                                </button>
                              </div>
                            ) : (
                              <button
                                type="button"
                                onClick={async () => {
                                  setActiveGame(invite.gameKey)
                                  if (invite.gameKey === 'wordchain' && invite.sessionId) {
                                    setActiveJoinSessionId(invite.sessionId)
                                  }
                                  if (invite.sessionId) {
                                    const { data } = await fetchSession(supabase, invite.sessionId)
                                    if (data) {
                                      if (roleOf(data, currentMemberId)) {
                                        applySession(data)
                                      } else {
                                        await joinRemote(data)
                                      }
                                    }
                                  }
                                  setTimeout(() => {
                                    const gameEl = document.getElementById('family-game-zone')
                                    if (gameEl) gameEl.scrollIntoView({ behavior: 'smooth', block: 'start' })
                                    else window.scrollTo({ top: 800, behavior: 'smooth' })
                                  }, 150)
                                }}
                                className="px-3 py-1.5 bg-primary text-on-primary font-display font-black text-xs rounded-lg shadow-sticker active:scale-95 transition shrink-0 self-end sm:self-auto"
                              >
                                👉 바로 입장하기
                              </button>
                            )}
                          </div>
                        )
                      })()}
                      {time && <p className="text-[11px] text-foreground-muted mt-1">{time}</p>}
                    </div>
                  </div>
                )
              })
            )}
          </div>

          {/* 위로 스크롤해 이전 기록을 읽는 중일 때 최신 대화로 원클릭 복귀하는 플로팅 칩 */}
          {showScrollBottomBtn && (
            <button
              type="button"
              onClick={() => {
                isNearBottomRef.current = true
                setShowScrollBottomBtn(false)
                scrollToBottom('smooth')
              }}
              className="absolute bottom-4 left-1/2 -translate-x-1/2 px-3 py-1.5 bg-primary text-on-primary rounded-full text-xs font-display font-bold shadow-sticker flex items-center gap-1.5 animate-bounce z-10 active:scale-95 transition"
              aria-label="최신 메시지로 스크롤"
            >
              <i className="ph-bold ph-arrow-down text-xs"></i>
              <span>최신 대화 보기</span>
            </button>
          )}
        </div>
        <form onSubmit={handleChatSubmit} className="flex items-center gap-2">
          {/* 예전에는 아무나 발신자를 골라 다른 사람 이름으로 말할 수 있었다.
              지금 앱을 쓰는 사람으로 고정한다 — 홈에서 누구로 들어왔는지가 곧 발신자다. */}
          <span
            className="flex items-center gap-1.5 bg-surface-muted rounded-full pl-2 pr-3 py-2 text-[13px] font-display font-bold border border-border shrink-0"
            title="홈에서 고른 사람으로 보내요"
          >
            <span className="text-[15px]" aria-hidden="true">
              {characterOf(members.find((m) => m.member_id === chatSenderId))}
            </span>
            {memberName(chatSenderId)}
          </span>
          <input
            type="text"
            value={chatInput}
            onChange={(e) => setChatInput(e.target.value)}
            placeholder="메시지를 입력"
            maxLength={500}
            className="flex-1 bg-surface-muted rounded-full px-4 py-2.5 text-[14px] border border-border outline-none min-w-0"
            autoComplete="off"
          />
          <button
            type="submit"
            disabled={sending}
            className="w-10 h-10 rounded-full bg-primary text-on-primary flex items-center justify-center shrink-0 active:scale-90 transition duration-150 disabled:opacity-60"
            aria-label="보내기"
          >
            <i className="ph-bold ph-paper-plane-right text-base"></i>
          </button>
        </form>
      </div>

      <div id="family-game-zone" className="relative bg-foreground border-2 border-foreground rounded-md shadow-sticker p-card-padding mb-4 rotate-[-1deg]">
        <span className="absolute -top-2 left-6 w-11 h-4 bg-tape-yellow/90 rotate-[-4deg] rounded-sm" aria-hidden="true"></span>
        <div className="flex items-center justify-between gap-2">
          <p className="font-display font-bold text-[15px] flex items-center gap-2 text-on-primary">
            <i className="ph-duotone ph-game-controller text-xl text-tape-yellow"></i>미니게임존
          </p>
          <span className="bg-tape-yellow text-foreground font-display font-bold text-[12px] rounded-full px-3 py-1 whitespace-nowrap">
            가족 포인트: {points === null ? '-' : points.total.toLocaleString('ko-KR')}p
          </span>
        </div>
        <p className="text-[13px] text-white/70 mt-2">
          한 판 이기면 10p, 비기면 5p, 할일을 하나 끝내면 {TODO_POINT}p가 쌓여요.
        </p>
        {points !== null && (
          <p className="text-[12px] text-white/60 mt-1">
            게임 {points.game.toLocaleString('ko-KR')}p · 할일 {points.todo.toLocaleString('ko-KR')}p
          </p>
        )}
      </div>

      <FamilyRewards points={points?.total ?? null} />

      <div className="relative bg-surface border-2 border-foreground rounded-md shadow-sticker p-card-padding">
        <p className="font-display font-bold text-[15px] mb-3 flex items-center gap-2">
          <i className="ph-duotone ph-users-three text-xl text-accent"></i>선수 선택 · 턴제 대전
        </p>

        {/* 원격 대전. 방을 만들면 상대가 자기 기기에서 참가한다. */}
        <div className="bg-surface-muted rounded-md px-3 py-3 mb-4">
          {session ? (
            <>
              <div className="flex items-center justify-between gap-2 mb-1.5">
                <p className="font-display font-bold text-[13px]">
                  원격 대전 · {GAME_TABS.find((t) => t.key === session.game_key)?.label}
                </p>
                <button
                  type="button"
                  onClick={exitRemote}
                  className="text-[12px] font-display font-bold text-foreground-muted shrink-0 active:scale-95 transition duration-150"
                >
                  나가기
                </button>
              </div>
              <p className="text-[12px] text-foreground-muted leading-[18px]">
                {!session.p2_member_id
                  ? '상대가 참가하기를 누르면 시작해요.'
                  : session.winner
                    ? '판이 끝났어요. 새 게임을 누르면 다시 시작해요.'
                    : myTurn
                      ? '내 차례예요.'
                      : `${memberName(session.turn === 'p1' ? session.p1_member_id : session.p2_member_id)}의 차례예요.`}
              </p>
              <p className="text-[12px] text-foreground-muted mt-1">
                {memberName(session.p1_member_id)}
                {session.p2_member_id ? ` vs ${memberName(session.p2_member_id)}` : ' vs 대기 중'}
                {remoteRole ? '' : ' · 구경 중'}
              </p>
            </>
          ) : (
            <>
              <p className="font-display font-bold text-[13px] mb-1.5">따로 있는 가족과 대결하기</p>
              <p className="text-[12px] text-foreground-muted leading-[18px] mb-2">
                방을 만들고 가족톡으로 초대장을 보내요. 상대가 수락하면 각자의 기기에서 대결할 수 있어요!
              </p>
              <div className="flex flex-wrap gap-1.5 mb-2">
                {GAME_TABS.map((t) => (
                  <button
                    key={t.key}
                    type="button"
                    onClick={() => {
                      setInviteModalGame(t.key)
                      setSelectedInviteTarget('')
                    }}
                    disabled={remoteBusy || !effectiveMemberId}
                    className="bg-surface border border-border rounded-full px-3 py-1.5 text-[12px] font-display font-bold active:scale-95 transition duration-150 disabled:opacity-60 flex items-center gap-1 hover:border-primary"
                  >
                    <span>{GAME_INVITES[t.key]?.icon || '🎮'}</span>
                    <span>{t.label} 초대하기</span>
                  </button>
                ))}
              </div>
              {/* 남이 하고 있는 판을 구경만 하는 '보기'는 없앴다 — 열어도 아무것도
                  누를 수 없어서 화면이 멈춘 것처럼 보였다. 목록에는 내가 실제로
                  낄 수 있는 방만 남긴다: 기다리는 방, 그리고 내가 하던 방. */}
              {myRooms.length > 0 && (
                <ul className="flex flex-col gap-1.5">
                  {myRooms.map((row) => {
                    const mine = roleOf(row, currentMemberId)
                    return (
                      <li key={row.session_id} className="flex items-center justify-between gap-2">
                        <span className="text-[12px] text-foreground-muted min-w-0">
                          {mine ? '내가 하던 ' : `${memberName(row.p1_member_id)}의 `}
                          {GAME_TABS.find((t) => t.key === row.game_key)?.label}
                          {mine && row.p2_member_id
                            ? ` · ${memberName(mine === 'p1' ? row.p2_member_id : row.p1_member_id)}와 대전 중`
                            : ''}
                        </span>
                        <button
                          type="button"
                          onClick={() => (mine ? applySession(row) : joinRemote(row))}
                          disabled={remoteBusy}
                          className="text-[12px] font-display font-bold text-primary shrink-0 active:scale-95 transition duration-150 disabled:opacity-60"
                        >
                          {mine ? '다시 열기' : '참가하기'}
                        </button>
                      </li>
                    )
                  })}
                </ul>
              )}
              <p className="text-[11px] text-foreground-muted mt-2">
                방은 마지막으로 둔 뒤 2시간이 지나면 저절로 사라져요. 목록이 쌓이지 않아요.
              </p>
            </>
          )}
          {remoteMsg && <p className="text-[12px] text-destructive mt-2 leading-[18px]">{remoteMsg}</p>}
        </div>

        {/* 선수 줄이 곧 차례 표시다. 원격 대전에서는 선수가 세션에 박혀 있어서
            고를 수 있는 값이 아니다 — 예전에는 눌리지 않는 select가 남아 있어서
            대전 상대와 다른 이름이 그대로 보였다. */}
        {activeGame !== 'wordchain' && (
          <div className="grid grid-cols-2 gap-2 mb-4">
            {['p1', 'p2'].map((key) => {
              const memberId = session
                ? key === 'p1'
                  ? session.p1_member_id
                  : session.p2_member_id
                : key === 'p1'
                  ? player1Id
                  : player2Id
              const waiting = Boolean(session) && !memberId
              const isTurn = !activeState.winner && activeState.turn === key && !waiting
              const isMe = Boolean(memberId) && memberId === currentMemberId
              const won = activeState.winner === key
              return (
                <div
                  key={key}
                  className={`rounded-md border-2 px-2.5 py-2 transition duration-150 ${
                    won
                      ? 'border-foreground bg-secondary-dark text-on-secondary shadow-sticker'
                      : isTurn
                        ? isMe
                          ? 'border-foreground bg-primary text-on-primary shadow-sticker'
                          : 'border-foreground bg-pastel-sky'
                        : 'border-border bg-surface-muted'
                  }`}
                >
                  <p className="text-[11px] font-display font-bold opacity-80">
                    {key === 'p1' ? '선수1' : '선수2'}
                    {won ? ' · 승리!' : isTurn ? (isMe ? ' · 내 차례!' : ' · 지금 차례') : ''}
                  </p>
                  {session ? (
                    <p className="font-display font-bold text-[14px] truncate">
                      {waiting ? (
                        '참가를 기다려요'
                      ) : (
                        <>
                          <span aria-hidden="true">
                            {characterOf(members.find((m) => m.member_id === memberId))}
                          </span>{' '}
                          {memberName(memberId)}
                        </>
                      )}
                    </p>
                  ) : (
                    <select
                      value={memberId}
                      onChange={(e) => (key === 'p1' ? setPlayer1Id(e.target.value) : setPlayer2Id(e.target.value))}
                      className="w-full bg-surface rounded-md px-1.5 py-1 text-[13px] font-display font-bold text-foreground border border-border outline-none"
                    >
                      {members.map((m) => (
                        <option key={m.member_id} value={m.member_id}>
                          {characterOf(m)} {m.name}
                        </option>
                      ))}
                    </select>
                  )}
                </div>
              )
            })}
          </div>
        )}

        <div className="grid grid-cols-2 gap-2 mb-4">
          {GAME_TABS.map((tab) => (
            <button
              key={tab.key}
              type="button"
              onClick={() => {
                if (session) return
                if (activeGame === tab.key) return
                const isBingoInProgress = activeGame === 'bingo' && !bingo.winner && (bingo.boards?.p1?.some((c) => c.marked) || bingo.boards?.p2?.some((c) => c.marked))
                const isUpdownInProgress = activeGame === 'updown' && !updown.winner && updown.history?.length > 0
                const isPuzzleInProgress = activeGame === 'worldpuzzle' && !puzzle.winner && (puzzle.p1?.moves > 0 || puzzle.moves > 0)
                if (isBingoInProgress || isUpdownInProgress || isPuzzleInProgress) {
                  if (!window.confirm('현재 게임이 진행 중입니다. 다른 게임으로 전환하시겠습니까?\n진행 중인 내용은 초기화될 수 있습니다.')) {
                    return
                  }
                }
                setActiveGame(tab.key)
              }}
              disabled={Boolean(session) && session.game_key !== tab.key}
              className={`game-tab relative flex flex-col items-start gap-1 ${tab.bgClass} border border-border rounded-md p-3 text-left transition duration-150`}
              data-active={activeGame === tab.key}
            >
              <span className="game-tab-dot absolute top-2.5 right-2.5 w-2 h-2 rounded-full bg-border" aria-hidden="true"></span>
              <i className={`ph-bold ${tab.icon} text-xl text-foreground`} aria-hidden="true"></i>
              <span className="font-display font-bold text-[13px] text-foreground">{tab.label}</span>
              <span className="text-[11px] text-foreground-muted leading-tight">{tab.sub}</span>
            </button>
          ))}
        </div>

        {activeGame === 'wordchain' && (
          <WordChainGame
            supabase={supabase}
            familyId={familyId}
            channelRef={channelRef}
            members={members}
            onlineIds={onlineIds}
            currentMemberId={currentMemberId}
            joinSessionId={activeJoinSessionId}
            onClearJoinSession={() => setActiveJoinSessionId(null)}
            onRecordWinner={(winnerId) =>
              finishRound(
                'wordchain',
                nextRoundId++,
                winnerId === player1Id ? 'p1' : winnerId === player2Id ? 'p2' : 'p1'
              )
            }
          />
        )}

        {activeGame === 'bingo' && (
          <div>
            <p className="text-[13px] text-foreground-muted mb-3">
              내 차례에 문제가 <strong>두 개</strong> 나와요. 둘 중 <strong>원하는 쪽</strong>을 풀어서, 내 판에서 그 정답 칸을
              눌러요. 내 줄에 필요한 칸을 골라 뚫는 게 요령! 먼저 한 줄을 완성하면 승리해요.
            </p>
            <p className="text-[13px] text-foreground-muted text-center mb-2">
              {bingo.winner ? '문제' : `${bingo.turn === 'p1' ? player1 : player2}의 문제 — 둘 중 하나만 풀면 돼요`}
            </p>
            <div className="grid grid-cols-2 gap-2 mb-3">
              {(bingo.winner ? [] : bingo.problems).map((q, i) => (
                <div key={i} className="bg-surface-muted rounded-md px-3 py-3 text-center">
                  <p className="font-display font-extrabold text-[24px]">{q.text}</p>
                </div>
              ))}
              {bingo.winner && (
                <div className="col-span-2 bg-surface-muted rounded-md px-3 py-3 text-center">
                  <p className="font-display font-extrabold text-[24px]">-</p>
                </div>
              )}
            </div>

            {bingo.feedback && !bingo.winner && (
              <p
                className={`text-[13px] font-display font-bold text-center mb-3 ${
                  bingo.feedback.ok ? 'text-secondary' : 'text-destructive'
                }`}
              >
                {bingo.feedback.ok
                  ? `${bingo.feedback.who === 'p1' ? player1 : player2}: ${bingo.feedback.text} = ${bingo.feedback.value} 정답! 칸을 뚫었어요.`
                  : `${bingo.feedback.who === 'p1' ? player1 : player2}: ${bingo.feedback.value}은(는) 아니에요. 정답은 ${bingo.feedback.answers.join(' 또는 ')}였어요.`}
              </p>
            )}
            <div className="grid grid-cols-2 gap-4 mb-3">
              {['p1', 'p2'].map((key) => (
                <div key={key}>
                  <p className={`text-[12px] font-display font-bold text-center mb-1 ${key === bingo.turn && !bingo.winner ? 'text-primary' : 'text-foreground-muted'}`}>
                    {key === 'p1' ? player1 : player2}
                    {key === bingo.turn && !bingo.winner ? ' · 이 판을 뚫어요' : ''}
                  </p>
                  <div className="grid grid-cols-3 gap-1.5">
                    {bingo.boards[key].map((cell, idx) => (
                      <button
                        key={idx}
                        type="button"
                        onClick={() => handleBingoClick(key, idx)}
                        disabled={!!bingo.winner || key !== bingo.turn || cell.marked || !myTurn}
                        data-marked={cell.marked}
                        className="bingo-cell bg-surface-muted border border-border rounded-md py-2.5 font-display font-bold text-[14px] active:scale-95 transition duration-150 disabled:opacity-50"
                      >
                        {cell.value}
                      </button>
                    ))}
                  </div>
                </div>
              ))}
            </div>
            <p className="text-[14px] font-display font-bold text-center mb-3">
              {bingo.winner ? `${bingo.winner === 'p1' ? player1 : player2} 승리! 한 줄을 완성했어요.` : ' '}
            </p>
            <button
              type="button"
              onClick={() => {
                const isBingoInProgress = !bingo.winner && (bingo.boards?.p1?.some((c) => c.marked) || bingo.boards?.p2?.some((c) => c.marked))
                if (isBingoInProgress) {
                  if (!window.confirm('정말 새 게임을 시작할까요?\n현재 진행 중인 빙고 게임이 초기화됩니다.')) {
                    return
                  }
                }
                setBingo((prev) => newBingoState(prev.winner === 'p1' ? 'p2' : 'p1'))
              }}
              className="w-full bg-surface-muted border border-border rounded-md py-2.5 font-display font-bold text-[14px] active:scale-[0.97] transition duration-150"
            >
              새 게임
            </button>
          </div>
        )}

        {activeGame === 'worldpuzzle' && (
          <WorldPuzzleGame
            state={puzzle}
            onStateChange={setPuzzle}
            player1={player1}
            player2={player2}
            myTurn={myTurn}
            onNewGame={(destinationId, mode) =>
              setPuzzle(newWorldPuzzleState(puzzle.winner === 'p1' ? 'p2' : 'p1', destinationId, mode || puzzle.mode))
            }
            session={session}
            currentMemberId={currentMemberId}
            onInviteFamily={(gameKey) => {
              setInviteModalGame(gameKey || 'worldpuzzle')
              setSelectedInviteTarget('')
            }}
          />
        )}

        {activeGame === 'updown' && (
          <div>
            <p className="text-[13px] text-foreground-muted mb-3">
              둘이 <strong>각자 다른</strong> 숨은 숫자(1~100)를 받았어요. 번갈아 자기 숫자를 불러 맞히고, 틀리면 업/다운 힌트로
              내 범위가 좁아져요. 자기 숫자를 <strong>먼저</strong> 맞힌 사람이 승리!
            </p>

            <div className="grid grid-cols-2 gap-2 mb-3">
              {['p1', 'p2'].map((key) => (
                <div
                  key={key}
                  className={`bg-surface-muted rounded-md px-3 py-2.5 text-center ${
                    key === updown.turn && !updown.winner ? 'ring-2 ring-primary' : ''
                  }`}
                >
                  <p className="text-[12px] text-foreground-muted">
                    {key === 'p1' ? player1 : player2}의 남은 범위
                  </p>
                  <p className="font-display font-extrabold text-[20px]">
                    {updown.ranges[key].low} ~ {updown.ranges[key].high}
                  </p>
                </div>
              ))}
            </div>

            <form onSubmit={handleUpdownGuess} className="flex items-center gap-2 mb-3">
              <input
                type="number"
                inputMode="numeric"
                value={updownGuess}
                onChange={(e) => setUpdownGuess(e.target.value)}
                min={updownRange.low}
                max={updownRange.high}
                disabled={!!updown.winner || !myTurn}
                placeholder={`${updownRange.low}~${updownRange.high} 사이의 숫자`}
                className="flex-1 bg-surface rounded-md px-3 py-2.5 text-[15px] border border-border outline-none focus:border-foreground transition duration-150 min-w-0"
                autoComplete="off"
              />
              <button
                type="submit"
                disabled={!!updown.winner || !myTurn}
                className="px-4 h-11 rounded-md bg-primary text-on-primary border-2 border-foreground shadow-sticker font-display font-bold text-[14px] shrink-0 active:translate-x-1 active:translate-y-1 active:shadow-none transition-all duration-150 disabled:opacity-60"
              >
                말하기
              </button>
            </form>

            {updown.history.length > 0 && (
              <ul className="flex flex-col gap-1.5 mb-3 max-h-32 overflow-y-auto pr-1">
                {updown.history.map((h, i) => (
                  <li key={i} className="flex items-center justify-between bg-surface-muted rounded-md px-3 py-1.5">
                    <span className="text-[13px] font-display font-bold">
                      {h.who === 'p1' ? player1 : player2} · {h.n}
                    </span>
                    <span
                      className={`text-[12px] font-display font-bold ${
                        h.hint === 'hit' ? 'text-secondary' : h.hint === 'up' ? 'text-primary' : 'text-accent'
                      }`}
                    >
                      {h.hint === 'hit' ? '정답!' : h.hint === 'up' ? '업 ↑' : '다운 ↓'}
                    </span>
                  </li>
                ))}
              </ul>
            )}

            <p className="text-[14px] font-display font-bold text-center mb-3">
              {updown.winner
                ? `${updown.winner === 'p1' ? player1 : player2} 승리! 숨은 숫자는 ${updown.secrets[updown.winner]}이었어요.`
                : ' '}
            </p>
            <button
              type="button"
              onClick={() => {
                const isUpdownInProgress = !updown.winner && updown.history?.length > 0
                if (isUpdownInProgress) {
                  if (!window.confirm('정말 새 게임을 시작할까요?\n현재 진행 중인 숫자 맞히기 게임이 초기화됩니다.')) {
                    return
                  }
                }
                resetUpdown()
              }}
              className="w-full bg-surface-muted border border-border rounded-md py-2.5 font-display font-bold text-[14px] active:scale-[0.97] transition duration-150"
            >
              새 게임
            </button>
          </div>
        )}
      </div>

      {/* 게임 대전 초대 모달 */}
      {inviteModalGame && (
        <div className="fixed inset-0 bg-black/60 backdrop-blur-xs flex items-center justify-center p-4 z-50 animate-fade-in">
          <div className="bg-surface border-2 border-foreground rounded-2xl p-5 max-w-sm w-full shadow-sticker animate-pop">
            <div className="flex items-center justify-between mb-4">
              <p className="font-display font-black text-base flex items-center gap-1.5 text-foreground">
                <span className="text-xl">{GAME_INVITES[inviteModalGame]?.icon || '🎮'}</span>
                {GAME_INVITES[inviteModalGame]?.label} 대결 신청
              </p>
              <button
                type="button"
                onClick={() => { setInviteModalGame(null); setInviteError('') }}
                className="p-1 text-foreground-muted hover:text-foreground text-sm"
                disabled={inviteSending}
              >
                ✕
              </button>
            </div>

            <p className="text-xs text-foreground-muted mb-3">
              대결할 가족을 선택하세요. 가족톡으로 초대장이 전송되고 실시간 알림이 울립니다!
            </p>

            {/* 에러 메시지: 모달 안에 직접 표시 */}
            {inviteError && (
              <div className="bg-destructive/10 border border-destructive rounded-xl px-3 py-2.5 mb-3 flex items-start gap-2">
                <i className="ph-bold ph-warning-circle text-destructive mt-0.5 shrink-0"></i>
                <p className="text-xs text-destructive leading-[18px]">{inviteError}</p>
              </div>
            )}

            <div className="flex flex-col gap-2 mb-4 max-h-48 overflow-y-auto">
              <button
                type="button"
                onClick={() => setSelectedInviteTarget('')}
                disabled={inviteSending}
                className={`p-2.5 rounded-xl border-2 text-left flex items-center justify-between transition ${
                  selectedInviteTarget === ''
                    ? 'border-primary bg-primary/10 text-primary font-bold shadow-xs'
                    : 'border-border bg-surface-muted hover:bg-surface text-foreground'
                }`}
              >
                <div className="flex items-center gap-2">
                  <span className="text-lg">👨‍👩‍👧‍👦</span>
                  <span className="text-sm">가족 모두에게 초대장 보내기</span>
                </div>
                {selectedInviteTarget === '' && <i className="ph-bold ph-check text-primary"></i>}
              </button>

              {members
                .filter((m) => m.member_id !== effectiveMemberId)
                .map((m) => {
                  const isSelected = selectedInviteTarget === m.member_id
                  return (
                    <button
                      key={m.member_id}
                      type="button"
                      onClick={() => setSelectedInviteTarget(m.member_id)}
                      disabled={inviteSending}
                      className={`p-2.5 rounded-xl border-2 text-left flex items-center justify-between transition ${
                        isSelected
                          ? 'border-primary bg-primary/10 text-primary font-bold shadow-xs'
                          : 'border-border bg-surface-muted hover:bg-surface text-foreground'
                      }`}
                    >
                      <div className="flex items-center gap-2">
                        <span className="text-lg">{characterOf(m) || '👤'}</span>
                        <span className="text-sm">{m.name}</span>
                      </div>
                      {isSelected && <i className="ph-bold ph-check text-primary"></i>}
                    </button>
                  )
                })}
            </div>

            <div className="grid grid-cols-2 gap-2">
              <button
                type="button"
                onClick={() => { setInviteModalGame(null); setInviteError('') }}
                disabled={inviteSending}
                className="py-2.5 border border-border rounded-xl text-xs font-bold text-foreground-muted hover:bg-surface-muted active:scale-95 transition disabled:opacity-50"
              >
                취소
              </button>
              <button
                type="button"
                onClick={() => { setInviteError(''); startRemote(inviteModalGame, selectedInviteTarget || null) }}
                disabled={inviteSending || remoteBusy}
                className="py-2.5 bg-primary text-on-primary font-display font-black text-xs rounded-xl shadow-sticker active:scale-95 transition disabled:opacity-60 flex items-center justify-center gap-1.5"
              >
                {inviteSending ? (
                  <>
                    <i className="ph-bold ph-circle-notch animate-spin"></i>
                    전송 중...
                  </>
                ) : (
                  <>
                    <i className="ph-bold ph-paper-plane-tilt"></i>
                    초대장 보내기
                  </>
                )}
              </button>
            </div>
          </div>
        </div>
      )}

      <div className="flex-1"></div>
    </>
  )
}

export default FamilyRoomScreen
