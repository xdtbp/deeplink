import { Component, type ReactNode } from 'react'
import { translate } from '../../i18n/index.js'
import { Button } from './Button.js'

type Props = {
  children: ReactNode
  /** 切换会话时自动清掉上一次的渲染错误 */
  resetKey?: string
}

type State = { failed: boolean }

/** 单个会话渲染炸掉时兜底，避免整个界面白屏 */
export class SessionErrorBoundary extends Component<Props, State> {
  override state: State = { failed: false }

  static getDerivedStateFromError(): State {
    return { failed: true }
  }

  override componentDidUpdate(previous: Props) {
    if (this.state.failed && previous.resetKey !== this.props.resetKey) {
      this.setState({ failed: false })
    }
  }

  override render() {
    if (this.state.failed) {
      return (
        <div
          role="alert"
          style={{
            margin: '24px auto',
            maxWidth: 420,
            padding: '18px 20px',
            borderRadius: 12,
            border: '1px solid rgba(128,128,128,0.35)',
            color: 'var(--dsw-alias-label-secondary, #666)',
            textAlign: 'center',
          }}
        >
          <div style={{ marginBottom: 12 }}>{translate('sessionLoadFailed')}</div>
          <Button size="s" variant="outlined" onClick={() => this.setState({ failed: false })}>
            {translate('retry')}
          </Button>
        </div>
      )
    }
    return this.props.children
  }
}