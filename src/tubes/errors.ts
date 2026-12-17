export class EOFError extends Error {
  constructor(msg = 'EOF reached') {
    super(msg);
    this.name = 'EOFError';
  }
}

export class TimeoutError extends Error {
  constructor(msg = 'timed out') {
    super(msg);
    this.name = 'TimeoutError';
  }
}
