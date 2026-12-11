import type { TranslationKey } from '../../i18n/index.js'
import type { Session, SessionSummary } from '../../services/chat/types.js'

type Translate = (key: TranslationKey) => string

export const TOUR_DEMO_SESSION_ID = 'tour-demo-session'

/** 引导期间始终使用示例会话，避免把用户真实的历史和提问展示出来 */
export const buildTourDemoSession = (t: Translate): Session => {
  const now = Date.now()
  return {
    id: TOUR_DEMO_SESSION_ID,
    title: t('tourDemoSessionTitle'),
    createdAt: now - 3_600_000,
    updatedAt: now,
    messages: [
      {
        id: 'tour-demo-user',
        role: 'user',
        content: t('tourDemoUserMessage'),
        files: [],
        createdAt: now - 120_000,
      },
      {
        id: 'tour-demo-assistant',
        role: 'assistant',
        createdAt: now - 60_000,
        model: null,
        prefix: false,
        status: 'done',
        blocks: [{ type: 'text', text: t('tourDemoAssistantMessage') }],
      },
    ],
  }
}

export const buildTourDemoSessions = (t: Translate): SessionSummary[] => {
  const now = Date.now()
  return [
    {
      id: TOUR_DEMO_SESSION_ID,
      title: t('tourDemoSessionTitle'),
      createdAt: now - 3_600_000,
      updatedAt: now,
      pinned: false,
    },
    {
      id: 'tour-demo-session-code',
      title: t('tourDemoSessionCode'),
      createdAt: now - 86_400_000,
      updatedAt: now - 86_400_000,
      pinned: false,
    },
    {
      id: 'tour-demo-session-notes',
      title: t('tourDemoSessionNotes'),
      createdAt: now - 3 * 86_400_000,
      updatedAt: now - 3 * 86_400_000,
      pinned: false,
    },
  ]
}
