// One pool per warm function instance. No external lock, cron or polling.
// Idle capacity is shared. When both queues have work, admit 3 Pro : 1 Free.
export function generationQueue(capacity, maxWaitMs = 30000) {
  const pro = [], free = [];
  let active = 0, streak = 0;
  function drain() {
    while (active < capacity && (pro.length || free.length)) {
      const priority = pro.length && (!free.length || streak < 3);
      streak = priority && free.length ? streak + 1 : 0;
      const entry = (priority ? pro : free).shift();
      clearTimeout(entry.timer);
      active++;
      let released = false;
      entry.resolve(() => {
        if (released) return;
        released = true;
        active--;
        drain();
      });
    }
  }
  return {
    get busy() { return active >= capacity; },
    acquire(isPro) {
      return new Promise(resolve => {
        const queue = isPro ? pro : free;
        const entry = { resolve };
        // Bound time spent waiting inside the Vercel execution budget.
        entry.timer = setTimeout(() => {
          queue.splice(queue.indexOf(entry), 1);
          resolve(null);
        }, maxWaitMs);
        queue.push(entry);
        drain();
      });
    }
  };
}

export const chatQueue = generationQueue(16);
export const imageQueue = generationQueue(4, 45000);
