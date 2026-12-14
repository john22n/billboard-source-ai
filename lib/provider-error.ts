// Provider messages and request bodies can contain caller data or transcripts.
export function providerErrorDetails(error: unknown) {
  if (!error || typeof error !== 'object') return { errorName: 'Unknown' }
  const status =
    'statusCode' in error
      ? error.statusCode
      : 'status' in error
        ? error.status
        : undefined
  const code = 'code' in error ? error.code : undefined
  return {
    errorName: error instanceof Error ? error.name : 'Unknown',
    status: typeof status === 'number' ? status : undefined,
    code:
      typeof code === 'number' ||
      (typeof code === 'string' && /^[A-Z0-9_]{1,32}$/.test(code))
        ? code
        : undefined,
  }
}
