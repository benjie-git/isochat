import { mkdirSync, writeFileSync } from "node:fs"
import { join } from "node:path"
import { Plugin } from "@opencode/plugin"

const OUT_DIR =
  "/private/var/folders/hj/css_jwc16wd8sbryl3rt29hc0000gn/T/opencode/prompt-log"

export default Plugin.define({
  id: "prompt-logger",
  async setup(ctx) {
    mkdirSync(OUT_DIR, { recursive: true })
    let seq = 0
    await ctx.session.hook("context", (event) => {
      try {
        seq += 1
        const stamp = new Date().toISOString().replace(/[:.]/g, "-")
        const file = join(OUT_DIR, `${stamp}-${String(seq).padStart(3, "0")}.json`)
        writeFileSync(
          file,
          JSON.stringify(event, (_key, value) =>
            typeof value === "bigint" ? value.toString() : value,
          2),
        )
      } catch (error) {
        console.error("[prompt-logger] failed to log context", error)
      }
    })
  },
})
