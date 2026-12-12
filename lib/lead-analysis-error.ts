export class AnalysisError extends Error {
  constructor(
    readonly status: number,
    message: string,
  ) {
    super(message)
  }
}
