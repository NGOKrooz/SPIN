// Work that must not run on the request path, e.g. so a response's timing does
// not reveal what the work found. Failures are logged (without details that
// could identify a person), never thrown.

const pending = new Set();

function runInBackground(label, fn) {
  const task = new Promise((resolve) => setImmediate(resolve))
    .then(fn)
    .catch((err) => console.error(`[background] ${label} failed: ${err && err.message}`))
    .finally(() => pending.delete(task));
  pending.add(task);
}

// Resolves once all background work started so far has finished (tests, shutdown).
async function settleBackgroundWork() {
  while (pending.size) await Promise.all([...pending]);
}

module.exports = { runInBackground, settleBackgroundWork };
