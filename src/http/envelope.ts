/** Every answer has the same shape: { success, data } or { success, error: { code, message } }. */

export interface ApiOk<T> {
  success: true;
  data: T;
}

export interface ApiError {
  success: false;
  error: { code: string; message: string };
}

export type ApiResponse<T> = ApiOk<T> | ApiError;

export const ok = <T>(data: T): ApiOk<T> => ({ success: true, data });

export const fail = (code: string, message: string): ApiError => ({ success: false, error: { code, message } });

/** Thrown by handlers for an answer the caller should see. Anything else becomes a plain 500. */
export class HttpError extends Error {
  override name = 'HttpError';
  constructor(
    readonly status: number,
    readonly code: string,
    message: string,
  ) {
    super(message);
  }
}
