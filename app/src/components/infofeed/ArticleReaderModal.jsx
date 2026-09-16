import { useEffect, useState } from 'react'

function ArticleReaderModal({ article, categoryLabel, onClose }) {
  const [detail, setDetail] = useState(null)
  const [loading, setLoading] = useState(true)
  const [error, setError] = useState(null)

  // 1. 기사 본문 전문 및 이미지 비동기 로드
  useEffect(() => {
    if (!article?.link && !article?.originallink) return
    const targetUrl = article.link || article.originallink

    let cancelled = false
    setLoading(true)
    setError(null)

    fetch(`/api/article?url=${encodeURIComponent(targetUrl)}`)
      .then((res) => res.json())
      .then((data) => {
        if (cancelled) return
        if (data.ok) {
          setDetail(data)
        } else {
          setError(data.error || '본문을 직접 불러오지 못했습니다.')
        }
      })
      .catch((err) => {
        if (cancelled) return
        setError(err.message || '네트워크 연결 상태를 확인해주세요.')
      })
      .finally(() => {
        if (!cancelled) setLoading(false)
      })

    return () => {
      cancelled = true
    }
  }, [article])

  if (!article) return null

  const targetLink = article.originallink || article.link
  const title = detail?.title || article.title
  const source = detail?.source || article.source
  const paragraphs = detail?.paragraphs || []
  const heroImage = detail?.image

  return (
    <div
      className="fixed inset-x-0 top-0 bottom-[58px] z-30 bg-background/95 backdrop-blur-md flex flex-col overflow-hidden animate-fade-in"
      role="dialog"
      aria-modal="true"
      aria-labelledby="article-reader-title"
    >
      <div className="max-w-md mx-auto w-full h-full bg-surface flex flex-col border-x border-border shadow-soft relative overflow-hidden">
        {/* 상단 고정 헤더 바 (하단바는 보이고, 상단에서 즉시 뒤로가기 가능) */}
        <header className="sticky top-0 bg-surface/95 backdrop-blur-md border-b border-border px-3 py-2.5 flex items-center justify-between z-20 shrink-0">
          <button
            type="button"
            onClick={onClose}
            className="flex items-center gap-1.5 px-2.5 py-1.5 rounded-lg bg-surface-muted hover:bg-border/60 text-foreground font-display font-bold text-[13.5px] active:scale-95 transition"
            aria-label="정보피드 목록으로 돌아가기"
          >
            <i className="ph-bold ph-arrow-left text-base text-primary"></i>
            <span>목록으로</span>
          </button>

          {categoryLabel && (
            <span className="text-[12px] font-bold text-foreground-muted px-2 py-0.5 rounded-full bg-surface-muted border border-border/80 truncate max-w-[130px]">
              {categoryLabel}
            </span>
          )}

          <div className="flex items-center gap-1">
            {targetLink && (
              <a
                href={targetLink}
                target="_blank"
                rel="noreferrer"
                className="w-8 h-8 rounded-full flex items-center justify-center text-foreground-muted hover:text-foreground hover:bg-surface-muted active:scale-90 transition"
                title="언론사 원문 새 창으로 열기"
                aria-label="언론사 원문 새 창으로 열기"
              >
                <i className="ph-bold ph-arrow-square-out text-base"></i>
              </a>
            )}
            <button
              type="button"
              onClick={onClose}
              className="w-8 h-8 rounded-full flex items-center justify-center text-foreground-muted hover:text-foreground hover:bg-surface-muted active:scale-90 transition"
              aria-label="닫기"
            >
              <i className="ph-bold ph-x text-lg"></i>
            </button>
          </div>
        </header>

        {/* 본문 스크롤 영역 */}
        <main className="flex-1 overflow-y-auto px-5 py-5 overscroll-contain">
          {/* 기사 출처 및 메타정보 */}
          <div className="flex items-center gap-2 mb-2.5 flex-wrap">
            {source && (
              <span className="px-2.5 py-0.5 rounded-md bg-primary/10 text-primary font-bold text-[12px] border border-primary/20">
                {source}
              </span>
            )}
            {article.date && (
              <span className="text-[12px] text-foreground-muted">
                {article.date}
              </span>
            )}
            <span className="text-[11px] text-success font-medium flex items-center gap-1 ml-auto">
              <i className="ph-fill ph-check-circle text-xs"></i>
              <span>화면 안 읽기 모드</span>
            </span>
          </div>

          {/* 기사 제목 */}
          <h1
            id="article-reader-title"
            className="font-display font-extrabold text-[20px] leading-[28px] text-foreground mb-4"
          >
            {title}
          </h1>

          {/* 대표 썸네일 이미지 */}
          {heroImage && (
            <div className="mb-5 rounded-xl overflow-hidden border border-border bg-surface-muted shadow-xs">
              <img
                src={heroImage}
                alt="기사 대표 이미지"
                className="w-full max-h-[260px] object-cover"
                onError={(e) => {
                  e.currentTarget.style.display = 'none'
                }}
              />
            </div>
          )}

          {/* 기사 본문 영역 */}
          <article className="text-foreground/90 font-sans text-[15px] leading-[26px] space-y-4">
            {/* 1) 전문이 파싱되어 있는 경우 */}
            {paragraphs.length > 0 ? (
              paragraphs.map((para, idx) => (
                <p key={idx} className="break-keep">
                  {para}
                </p>
              ))
            ) : (
              /* 2) 전문을 불러오는 중이거나 요약문만 있는 경우 */
              <div className="space-y-4">
                {article.description && (
                  <div className="bg-surface-muted/70 rounded-xl p-4 border border-border/80 text-foreground leading-[25px]">
                    <div className="flex items-center gap-1.5 font-display font-bold text-[13px] text-primary mb-1.5">
                      <i className="ph-duotone ph-newspaper-clipping text-base"></i>
                      <span>기사 핵심 요약</span>
                    </div>
                    <p className="break-keep">{article.description}</p>
                  </div>
                )}

                {loading && (
                  <div className="flex items-center justify-center gap-2 py-6 text-foreground-muted text-[13.5px]">
                    <i className="ph-bold ph-spinner animate-spin text-primary text-lg"></i>
                    <span>기사 전문을 가져오는 중입니다...</span>
                  </div>
                )}

                {!loading && error && (
                  <div className="text-center py-4 px-3 bg-surface-muted/40 rounded-xl border border-border/60">
                    <p className="text-[13px] text-foreground-muted mb-2">
                      언론사 보안 정책으로 본문 전체는 아래 버튼을 통해 확인하실 수 있어요.
                    </p>
                    {targetLink && (
                      <a
                        href={targetLink}
                        target="_blank"
                        rel="noreferrer"
                        className="inline-flex items-center gap-1.5 px-4 py-2 bg-primary text-on-primary rounded-lg font-bold text-[13px] shadow-xs active:scale-95 transition"
                      >
                        <span>원문 웹사이트에서 읽기</span>
                        <i className="ph-bold ph-arrow-square-out text-sm"></i>
                      </a>
                    )}
                  </div>
                )}
              </div>
            )}
          </article>

          {/* 하단 복귀 및 액션 영역 */}
          <div className="mt-8 pt-6 border-t border-border space-y-3 pb-8">
            <button
              type="button"
              onClick={onClose}
              className="w-full py-3 bg-primary text-on-primary rounded-xl font-display font-bold text-[15px] shadow-sticker flex items-center justify-center gap-2 active:scale-[0.98] transition"
            >
              <i className="ph-bold ph-arrow-left text-lg"></i>
              <span>목록으로 돌아가기</span>
            </button>

            {targetLink && (
              <a
                href={targetLink}
                target="_blank"
                rel="noreferrer"
                className="w-full py-2.5 bg-surface-muted hover:bg-border/60 text-foreground-muted hover:text-foreground rounded-xl font-display font-medium text-[13.5px] border border-border flex items-center justify-center gap-1.5 transition"
              >
                <span>언론사 원문 웹페이지 열기</span>
                <i className="ph-bold ph-arrow-square-out text-sm"></i>
              </a>
            )}
          </div>
        </main>
      </div>
    </div>
  )
}

export default ArticleReaderModal
