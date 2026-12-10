// Receives 20 ms RMS samples from the meeting audio, in all conversation modes.
export function createListeningActivity(onActivity) {
  let noise = 200, voiced = 0, quiet = 0, active = false, sinceUpdate = 0
  return level => {
    const loud = level > Math.max(noise * 3, 120)
    if (!active && !loud) noise = noise * .995 + level * .005
    if (loud) { voiced += 20; quiet = 0 } else quiet += 20
    sinceUpdate += 20
    if (!active && voiced >= 400) {
      active = true; sinceUpdate = 0; onActivity({ listening: true })
    } else if (active && quiet >= 700) {
      active = false; voiced = 0; sinceUpdate = 0
      onActivity({ listening: false, acknowledge: true })
    } else if (active && sinceUpdate >= 1000) {
      sinceUpdate = 0; onActivity({ listening: true })
    }
    if (!active && quiet >= 700) voiced = 0
  }
}
