// src/shared/utils/process-manager.js

const os = require('os');

const SIGNAL_NUMBERS = {
  SIGINT: os.constants?.signals?.SIGINT || 2,
  SIGTERM: os.constants?.signals?.SIGTERM || 15
};

class ProcessManager {
  constructor() {
    this.activeProcesses = new Set();
    this.cleanupHandlers = new Set();
    this._shuttingDown = false;
    this.setupCleanup();
  }

  registerCleanup(fn) {
    if (typeof fn !== 'function') return () => {};
    this.cleanupHandlers.add(fn);
    return () => this.cleanupHandlers.delete(fn);
  }

  runCleanupHandlersSync() {
    for (const handler of this.cleanupHandlers) {
      try {
        handler();
      } catch { /* ignore cleanup errors during shutdown */ }
    }
  }

  async handleTerminationSignal(signal) {
    // Yield to interactive sub-handlers (such as AI chat/streaming cancellation)
    // when they have registered an explicit temporary listener for this signal.
    if (signal === 'SIGINT' && process.listenerCount('SIGINT') > 1) {
      return;
    }
    if (this._shuttingDown) return;
    this._shuttingDown = true;

    const signum = SIGNAL_NUMBERS[signal] || (signal === 'SIGINT' ? 2 : 15);
    try {
      await Promise.race([
        this.killAll().catch(() => {}),
        new Promise(resolve => setTimeout(resolve, 1500))
      ]);
      for (const handler of this.cleanupHandlers) {
        try {
          await Promise.resolve(handler(signal));
        } catch { /* ignore */ }
      }
    } finally {
      process.exit(128 + signum);
    }
  }

  setupCleanup() {
    this._sigintHandler = () => { this.handleTerminationSignal('SIGINT'); };
    this._sigtermHandler = () => { this.handleTerminationSignal('SIGTERM'); };
    process.on('SIGINT', this._sigintHandler);
    process.on('SIGTERM', this._sigtermHandler);
    process.once('exit', () => {
      this.runCleanupHandlersSync();
      this.killAll().catch(() => {});
    });
  }

  register(childProcess) {
    this.activeProcesses.add(childProcess);
    childProcess.once('exit', () => { this.activeProcesses.delete(childProcess); });
    return childProcess;
  }

  async kill(childProcess, signal = 'SIGTERM') {
    return new Promise(resolve => {
      if (!childProcess || childProcess.killed) { resolve(); return; }
      let exited = false;
      let settled = false;
      const finish = () => {
        if (settled) return;
        settled = true;
        this.activeProcesses.delete(childProcess);
        resolve();
      };
      childProcess.once('exit', () => { exited = true; finish(); });
      childProcess.kill(signal);
      setTimeout(() => {
        // `.killed` only reflects that a signal was sent, not that the process exited,
        // so escalation must check the actual 'exit' event instead.
        if (!exited) {
          childProcess.kill('SIGKILL');
          setTimeout(finish, 2000);
        }
      }, 5000);
    });
  }

  async killAll() {
    await Promise.all(Array.from(this.activeProcesses).map(proc => this.kill(proc)));
    this.activeProcesses.clear();
  }

  get count() { return this.activeProcesses.size; }
}

module.exports = new ProcessManager();