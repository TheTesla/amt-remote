/** Error with a stable code for the UI and a German message for the person. */
export class AmtError extends Error {
  constructor(code, message, extra = {}) {
    super(message);
    this.name = 'AmtError';
    this.code = code;
    Object.assign(this, extra);
  }
}
