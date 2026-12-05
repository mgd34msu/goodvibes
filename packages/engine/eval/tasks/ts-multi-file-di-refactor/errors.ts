export type TransferErrorCode =
  | 'INVALID_AMOUNT'
  | 'SAME_ACCOUNT'
  | 'NOT_FOUND'
  | 'INSUFFICIENT_FUNDS'
  | 'STORAGE_ERROR';

export interface TransferError {
  readonly code: TransferErrorCode;
  readonly message: string;
}

export type Result<T, E> =
  | { readonly ok: true; readonly value: T }
  | { readonly ok: false; readonly error: E };
