export const artworkFormats = {
  bulletin: { width: 2304, height: 672, canvasHeight: 768 },
  poster: { width: 2496, height: 1152, canvasHeight: 1152 },
} as const

export type ArtworkFormat = keyof typeof artworkFormats

export const mockupPage = { width: 1224, height: 1584 } as const
