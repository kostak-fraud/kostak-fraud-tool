import { spawn } from "node:child_process";
import { createInterface } from "node:readline";
import { fileURLToPath } from "node:url";

const executable = process.env.KOSTAK_PYTHON || (process.platform === "win32" ? "python" : "python3");
const script = fileURLToPath(new URL("./ml/worker.py", import.meta.url));
const environment = { ...process.env, PYTHONDONTWRITEBYTECODE: "1", PYTHONUNBUFFERED: "1", OMP_NUM_THREADS: "1", OPENBLAS_NUM_THREADS: "1" };

export function trainPython(input, directory, progress, { adaptive = false } = {}) {
  return new Promise((resolve, reject) => {
    const process = spawn(executable, [script, adaptive ? "train-adaptive" : "train", input, directory], { env: environment, windowsHide: true, stdio: ["ignore", "pipe", "pipe"] });
    let errors = "";
    process.stderr.on("data", chunk => { errors = (errors + chunk).slice(-4000); });
    createInterface({ input: process.stdout }).on("line", line => {
      try { progress(JSON.parse(line).stage); } catch { /* Keep the training process diagnostics on stderr. */ }
    });
    const timeout = setTimeout(() => process.kill(), adaptive ? 720000 : 180000);
    process.once("error", error => { clearTimeout(timeout); reject(error); });
    process.once("close", code => {
      clearTimeout(timeout);
      if (code === 0) resolve();
      else reject(new Error(errors.trim() || `Training process exited (${code ?? "timeout"}).`));
    });
  });
}

export class InferenceClient {
  constructor(root, timeout = 3800) {
    this.root = root;
    this.timeout = timeout;
    this.sequence = 0;
    this.pending = new Map();
    this.process = null;
    this.retryAfter = 0;
    this.diagnostic = "";
  }

  start() {
    if (this.process) return this.process;
    if (Date.now() < this.retryAfter) throw new Error(this.diagnostic || "Python inference is temporarily unavailable.");
    const child = spawn(executable, [script, "serve", this.root], { env: environment, windowsHide: true, stdio: ["pipe", "pipe", "pipe"] });
    this.process = child;
    let stderr = "";
    child.stderr.on("data", chunk => { stderr = (stderr + chunk).slice(-2000); });
    const closed = error => {
      if (child !== this.process) return;
      this.diagnostic = stderr.trim() || error?.message || "Python inference process exited.";
      this.process = null;
      this.retryAfter = Date.now() + 1500;
      for (const request of this.pending.values()) { clearTimeout(request.timer); request.reject(new Error(this.diagnostic)); }
      this.pending.clear();
    };
    child.once("error", closed);
    child.once("close", () => closed());
    child.stdin.on("error", closed);
    createInterface({ input: child.stdout }).on("line", line => {
      let response;
      try { response = JSON.parse(line); } catch { return; }
      const request = this.pending.get(response.id);
      if (!request) return;
      this.pending.delete(response.id);
      clearTimeout(request.timer);
      if (response.error) request.reject(new Error(response.error));
      else request.resolve(response.result);
    });
    return child;
  }

  send(message) {
    return new Promise((resolve, reject) => {
      const child = this.start();
      const id = ++this.sequence;
      const timer = setTimeout(() => {
        this.pending.delete(id);
        this.diagnostic = "Python inference timed out.";
        child.kill();
        reject(new Error(this.diagnostic));
      }, this.timeout);
      this.pending.set(id, { timer, resolve, reject });
      child.stdin.write(`${JSON.stringify({ id, ...message })}\n`);
    });
  }

  close() { this.process?.stdin.end(); }
}
