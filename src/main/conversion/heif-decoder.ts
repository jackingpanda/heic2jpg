import libheif, { type HeifImage } from 'libheif-js/wasm-bundle'

const DEFAULT_MAX_PIXELS = 100_000_000

export interface DecodedHeif {
  width: number
  height: number
  data: Uint8ClampedArray
  isHdrTransfer?: boolean
}

/**
 * Decodes the primary still image from a HEIC/HEIF buffer via libheif-js,
 * enforcing dimension/pixel limits before RGBA allocation and always freeing handles.
 */
export async function decodePrimaryHeif(buffer: Buffer, maxPixels = DEFAULT_MAX_PIXELS): Promise<DecodedHeif> {
  if (!buffer?.length) {
    throw new Error('This file is empty.')
  }
  if (!Number.isFinite(maxPixels) || maxPixels <= 0) {
    throw new Error('Invalid maximum pixel limit.')
  }

  await libheif.ready

  const decoder = new libheif.HeifDecoder()
  let images: HeifImage[] = []
  try {
    images = decoder.decode(buffer) ?? []
    if (!images.length) {
      throw new Error('No still photo was found in this file.')
    }

    const primary = images.find(image => image.is_primary()) ?? images[0]
    const width = primary.get_width()
    const height = primary.get_height()
    if (!Number.isInteger(width) || !Number.isInteger(height) || width <= 0 || height <= 0) {
      throw new Error('This photo has invalid image dimensions.')
    }
    if (width * height > maxPixels) {
      throw new Error(
        maxPixels === DEFAULT_MAX_PIXELS
          ? 'This photo exceeds the 100 megapixel safety limit.'
          : `This photo exceeds the ${maxPixels} pixel safety limit.`
      )
    }

    const rgba = new Uint8ClampedArray(width * height * 4)
    const displayed = await new Promise<{ width: number; height: number; data: Uint8ClampedArray }>((resolve, reject) => {
      try {
        primary.display({ data: rgba, width, height }, displayData => {
          if (!displayData?.data?.length) {
            reject(new Error('This image could not be decoded.'))
            return
          }
          resolve(displayData)
        })
      } catch (error) {
        reject(error)
      }
    })

    return {
      width: displayed.width,
      height: displayed.height,
      data: displayed.data,
    }
  } finally {
    for (const image of images) {
      try {
        image.free()
      } catch {}
    }
    try {
      if (decoder.decoder && !decoder.decoder.isDeleted?.()) {
        decoder.decoder.delete()
      }
    } catch {}
  }
}
