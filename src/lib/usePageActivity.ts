import { useEffect, useRef } from 'react'
import { useLocation } from '@tanstack/react-router'
import { trackEvent } from './analytics'
import {
  createBrowserAnalyticsTracker,
  getActiveTracker,
  setActiveTracker,
} from './browserAnalytics'

export function usePageActivity() {
  const pathname = useLocation({ select: (location) => location.pathname })
  const path = pathname === '/book' ? '/book' : '/'
  const previous = useRef<'/' | '/book'>(path)

  useEffect(() => {
    const tracker = createBrowserAnalyticsTracker()
    if (!tracker) return
    setActiveTracker(tracker)
    const stop = tracker.start(previous.current)
    return () => {
      stop()
      if (getActiveTracker() === tracker) setActiveTracker(null)
    }
  }, [])

  useEffect(() => {
    if (previous.current === path) return
    previous.current = path
    const tracker = getActiveTracker()
    if (tracker) tracker.pageView(path)
    else if (path === '/book') trackEvent('book_page_view')
  }, [path])
}
