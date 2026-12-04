import type { ClientModule, ClientKeyEvent, ClientPointerEvent, JsonValue } from 'claude-code'

// One of the panel's buttons on the desktop, drawn as agentgraph draws its own. The hooks module (register.tsx) draws
// the button as a picture under this Client; this Client is clear and draws nothing. It tells the hooks module whether the
// pointer is over the button, and counts the presses and the keys that reach it, so a post that replaces one not yet
// delivered still carries them. A Client module is loaded on its own, so this file imports nothing but types.

/** What the hooks module is told: this instance (a new one starts its counts at 0), its presses, the keys that reached
 * it, and whether the pointer is over it. */
type Said = { at: string; n: number; k: number; hover: boolean }
type Machine = { said: Said; down: boolean; posted: string }
type State = { m: Machine }

const Button: ClientModule<JsonValue, State> = (_props, surface) => {
  const { Box } = surface.elements
  if (surface.state === undefined) {
    const m: Machine = {
      said: { at: `${Date.now().toString(36)}.${Math.random().toString(36).slice(2, 8)}`, n: 0, k: 0, hover: false },
      down: false,
      posted: '',
    }
    const send = () => {
      const text = JSON.stringify(m.said)
      if (text === m.posted) return
      m.posted = text
      surface.post(m.said)
    }
    /** Whether a point is on the button: the whole region is. */
    const isOn = (e: ClientPointerEvent) => {
      const x = e.fine?.x ?? e.x + 0.5
      const y = e.fine?.y ?? e.y + 0.5
      return x >= 0 && y >= 0 && (surface.columns <= 0 || x < surface.columns) && (surface.rows <= 0 || y < surface.rows)
    }
    surface.onPointer((e: ClientPointerEvent) => {
      if (e.type === 'leave') m.said = { ...m.said, hover: false }
      else {
        const on = isOn(e)
        if (e.type === 'down') m.down = e.button === 'left' && on
        if (e.type === 'up') {
          // A press is the left button let go on the button it went down on.
          if (m.down && on) m.said = { ...m.said, n: m.said.n + 1 }
          m.down = false
        }
        m.said = { ...m.said, hover: on }
      }
      send()
    })
    // Keys reach it once a click has given it the focus: any key says the keyboard is in use, Return and Space press.
    surface.onKey((k: ClientKeyEvent) => {
      const isPress = k.key === 'return' || k.key === 'space' || k.key === ' '
      m.said = { ...m.said, k: m.said.k + 1, n: m.said.n + (isPress ? 1 : 0) }
      send()
    })
    surface.setState({ m })
  }
  // Clear: the picture under it is the button.
  return <Box width="100%" height="100%" />
}

export default Button
