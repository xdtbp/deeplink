const IMAGE_EXT = /\.(png|jpe?g|webp|gif|bmp|heic|heif|avif)$/i

/** 服务端/本地附件是否图片：字段标记、MIME、文件名、以及运行时探测到的 blob MIME 任一满足。 */
export const isImageAttachment = ({
  isImage,
  isImageSnake,
  kind,
  mime,
  name,
  detectedMime,
}: {
  isImage?: boolean
  isImageSnake?: boolean
  kind?: string
  mime?: string
  name?: string
  detectedMime?: string
}): boolean =>
  isImage === true ||
  isImageSnake === true ||
  kind === 'image' ||
  /^image\//i.test(mime || '') ||
  /^image\//i.test(detectedMime || '') ||
  IMAGE_EXT.test(name || '')
