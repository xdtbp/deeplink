let active = false

/** 长按语音录音期间：侧滑等全局手势据此让路 */
export const setVoiceInputActive = (value: boolean): void => {
  active = value
}

export const isVoiceInputActive = (): boolean => active
