export class KernelError extends Error {
  readonly statusCode: number;
  readonly code: string;

  constructor(message: string, statusCode = 400, code = "KERNEL_ERROR") {
    super(message);
    this.name = "KernelError";
    this.statusCode = statusCode;
    this.code = code;
  }
}
