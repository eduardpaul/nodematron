/** Whether an MQTT topic matches a filter (+ one level, # the rest). It runs for every message,
 * against every subscription: it walks both texts level by level and makes no arrays. */
export function matches(filter: string, topic: string): boolean {
  const fl = filter.length,
    tl = topic.length;
  let fi = 0,
    ti = 0;
  for (;;) {
    // this level of the filter is [fi, fe), of the topic [ti, te)
    let fe = filter.indexOf("/", fi);
    if (fe < 0) fe = fl;
    const one = fe - fi === 1 ? filter.charCodeAt(fi) : 0;
    if (one === 35) return true; // "#"
    if (ti > tl) return false; // the topic has no more levels
    let te = topic.indexOf("/", ti);
    if (te < 0) te = tl;
    if (one !== 43) {
      // not "+": the same text
      if (fe - fi !== te - ti) return false;
      for (let k = fe - fi - 1; k >= 0; k--)
        if (filter.charCodeAt(fi + k) !== topic.charCodeAt(ti + k)) return false;
    }
    if (fe === fl) return te === tl; // the filter ends here: so must the topic
    fi = fe + 1;
    ti = te + 1;
  }
}
