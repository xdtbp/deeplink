let active = false

/** 语音输入状态（语音模式 / 录音中 / 转写中）：侧滑等全局手势据此让路 */
export const setVoiceInputActive = (value: boolean): void => {
  active = value
}

export const isVoiceInputActive = (): boolean => active
