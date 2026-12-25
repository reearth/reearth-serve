/** A request the gateway does not perform. The code is one an S3 client knows. */
export class Refusal extends Error {
  readonly status: number;
  readonly code: string;

  constructor(status: number, code: string, message: string) {
    super(message);
    this.name = "Refusal";
    this.status = status;
    this.code = code;
  }

  toResponse(method: string): Response {
    const body = `<?xml version="1.0" encoding="UTF-8"?>\n<Error><Code>${this.code}</Code><Message>${this.message}</Message></Error>`;
    return new Response(method === "HEAD" ? null : body, {
      status: this.status,
      headers: { "Content-Type": "application/xml" },
    });
  }
}

export function denied(message = "Access Denied"): Refusal {
  return new Refusal(403, "AccessDenied", message);
}

export function invalid(message: string): Refusal {
  return new Refusal(400, "InvalidRequest", message);
}
