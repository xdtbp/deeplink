import { useEffect, useState } from 'react'

/**
 * 远端账号头像。
 *
 * 直接交给 <img> 加载：DSH / DS 的头像地址大多是可直连的图片，
 * 之前先 fetch 成 blob 会被跨域策略挡住，表现就是「有头像却一直显示首字」。
 * 加载失败或没有地址时退回首字母占位，避免碎图。
 */
export const RemoteAvatarImage = ({
  src,
  name,
  className,
  fallbackClassName,
}: {
  src?: string
  name?: string
  className?: string
  fallbackClassName?: string
}) => {
  const [failed, setFailed] = useState(false)

  useEffect(() => {
    setFailed(false)
  }, [src])

  if (src && !failed) {
    return (
      <img
        src={src}
        alt=""
        className={className}
        referrerPolicy="no-referrer"
        onError={() => setFailed(true)}
      />
    )
  }
  return (
    <span className={fallbackClassName}>{(name || 'D').slice(0, 1).toUpperCase()}</span>
  )
}
