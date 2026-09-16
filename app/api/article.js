import { sendJson } from './_serviceKey.js'

function decodeEntities(text) {
  if (!text) return ''
  return text
    .replace(/&quot;/g, '"')
    .replace(/&#0?39;/g, "'")
    .replace(/&apos;/g, "'")
    .replace(/&lt;/g, '<')
    .replace(/&gt;/g, '>')
    .replace(/&nbsp;/g, ' ')
    .replace(/&amp;/g, '&')
    .trim()
}

function cleanHtmlToText(html) {
  if (!html) return ''
  return html
    .replace(/<script[\s\S]*?<\/script>/gi, '')
    .replace(/<style[\s\S]*?<\/style>/gi, '')
    .replace(/<span class="end_photo_org"[\s\S]*?<\/span>/gi, '')
    .replace(/<strong class="media_end_summary"[\s\S]*?<\/strong>/gi, '')
    .replace(/<div class="byline"[\s\S]*?<\/div>/gi, '')
    .replace(/<br\s*[\/]?>/gi, '\n')
    .replace(/<\/p>/gi, '\n\n')
    .replace(/<[^>]+>/g, '')
}

function metaFromHtml(html, prop) {
  const patterns = [
    new RegExp(`<meta[^>]+(?:property|name)=["']${prop}["'][^>]*content=["']([^"']+)["']`, 'i'),
    new RegExp(`<meta[^>]+content=["']([^"']+)["'][^>]*(?:property|name)=["']${prop}["']`, 'i'),
  ]
  for (const re of patterns) {
    const m = html.match(re)
    if (m) return decodeEntities(m[1])
  }
  return null
}

export default async function handler(req, res) {
  const { searchParams } = new URL(req.url, 'http://localhost')
  const targetUrl = (searchParams.get('url') || '').trim()

  if (!targetUrl) {
    return sendJson(res, 400, { ok: false, error: 'url 파라미터가 필요합니다.' })
  }

  let parsedUrl
  try {
    parsedUrl = new URL(targetUrl)
  } catch {
    return sendJson(res, 400, { ok: false, error: '유효한 URL이 아닙니다.' })
  }

  if (parsedUrl.protocol !== 'http:' && parsedUrl.protocol !== 'https:') {
    return sendJson(res, 400, { ok: false, error: 'http 또는 https 주소만 지원합니다.' })
  }

  try {
    const controller = new AbortController()
    const timeout = setTimeout(() => controller.abort(), 6000)

    const upstream = await fetch(targetUrl, {
      headers: {
        'user-agent':
          'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/124.0 Safari/537.36',
        'accept-language': 'ko-KR,ko;q=0.9',
        accept: 'text/html,application/xhtml+xml,application/xml;q=0.9,*/*;q=0.8',
      },
      redirect: 'follow',
      signal: controller.signal,
    })
    clearTimeout(timeout)

    if (!upstream.ok) {
      return sendJson(res, 200, {
        ok: false,
        error: `기사를 불러오지 못했습니다 (${upstream.status})`,
      })
    }

    const html = (await upstream.text()).slice(0, 500_000)

    // 메타데이터 추출
    const ogTitle = metaFromHtml(html, 'og:title')
    const titleTag = html.match(/<title[^>]*>([^<]*)<\/title>/i)
    const title = ogTitle || (titleTag ? decodeEntities(titleTag[1]) : '')

    const image = metaFromHtml(html, 'og:image') || metaFromHtml(html, 'twitter:image') || null
    const source = metaFromHtml(html, 'og:site_name') || parsedUrl.hostname.replace(/^www\./, '')

    // 본문 추출 (네이버 뉴스 및 일반 언론사 매칭)
    let rawBodyHtml = ''

    // 1. 네이버 뉴스 주요 셀렉터
    const naverMatch =
      html.match(/<article[^>]*id="dic_area"[^>]*>([\s\S]*?)<\/article>/i) ||
      html.match(/<div[^>]*id="newsct_article"[^>]*>([\s\S]*?)<\/div>/i) ||
      html.match(/<div[^>]*id="articleBodyContents"[^>]*>([\s\S]*?)<\/div>/i) ||
      html.match(/<div[^>]*id="article_body"[^>]*>([\s\S]*?)<\/div>/i) ||
      html.match(/<div[^>]*class="[^"]*article_body[^"]*"[^>]*>([\s\S]*?)<\/div>/i)

    if (naverMatch) {
      rawBodyHtml = naverMatch[1]
    } else {
      // 2. 일반 언론사 대표 셀렉터
      const articleMatch =
        html.match(/<article[^>]*>([\s\S]*?)<\/article>/i) ||
        html.match(/<div[^>]*itemprop="articleBody"[^>]*>([\s\S]*?)<\/div>/i) ||
        html.match(/<div[^>]*id="article-view-content-div"[^>]*>([\s\S]*?)<\/div>/i) ||
        html.match(/<div[^>]*class="[^"]*(?:article-body|news_view|entry-content)[^"]*"[^>]*>([\s\S]*?)<\/div>/i)

      if (articleMatch) {
        rawBodyHtml = articleMatch[1]
      }
    }

    let paragraphs = []
    if (rawBodyHtml) {
      const cleaned = cleanHtmlToText(rawBodyHtml)
      paragraphs = cleaned
        .split(/\n+/)
        .map((p) => decodeEntities(p).trim())
        .filter((p) => {
          if (!p || p.length < 5) return false
          // 기자 이메일, 저작권, 무단전재 등 필터링
          if (/기자\s*([a-zA-Z0-9._%+-]+@[a-zA-Z0-9.-]+\.[a-zA-Z]{2,})?/.test(p) && p.length < 50) return false
          if (/저작권자|무단\s*전재|재배포\s*금지|All\s*rights\s*reserved/i.test(p) && p.length < 80) return false
          return true
        })
    }

    // fallback: 본문 추출이 부족하면 og:description 사용
    if (paragraphs.length === 0) {
      const ogDesc = metaFromHtml(html, 'og:description')
      if (ogDesc) {
        paragraphs = [ogDesc]
      }
    }

    res.setHeader('cache-control', 's-maxage=1800, stale-while-revalidate=3600')
    return sendJson(res, 200, {
      ok: true,
      title,
      source,
      image,
      paragraphs,
    })
  } catch (err) {
    return sendJson(res, 200, {
      ok: false,
      error: err.name === 'AbortError' ? '기사 로딩 시간이 초과되었습니다.' : '기사 내용을 가져올 수 없습니다.',
    })
  }
}
