// Audio acknowledgement, not a claim that a transcript or action was saved.
export function createExpressionController(now = () => performance.now()) {
  let listeningUntil = 0, nodAt = -Infinity, lastNod = -Infinity
  return {
    update({ listening = false, acknowledge = false } = {}) {
      const time = now()
      listeningUntil = listening ? time + 2500 : 0
      if (acknowledge && time - lastNod >= 4000) nodAt = lastNod = time
    },
    pose(speaking = false) {
      const time = now()
      if (speaking) { listeningUntil = 0; nodAt = -Infinity }
      const age = (time - nodAt) / 1000
      // One clear dip, then a softer follow-through, returning to neutral.
      const nod = age >= 0 && age < 1.35
        ? Math.sin(Math.PI * age / 1.35) ** 2 * Math.sin(2 * Math.PI * age / 1.35) ** 2 * (1 - age / 2.7) : 0
      return { listening: time < listeningUntil, nod, speaking }
    },
  }
}
