import { readFileSync } from 'node:fs'
import { dirname } from 'node:path'
import { fileURLToPath } from 'node:url'
import { parse as parseYaml } from 'yaml'

/** The skill registration remains active until the owning plugin is disposed. */
export function registerSkill(ctx) {
  const path = fileURLToPath(new URL('../skills/dsh-better-subagent/SKILL.md', import.meta.url))
  const raw = readFileSync(path, 'utf8')
  const frontmatter = /^---\r?\n([\s\S]*?)\r?\n---(?:\r?\n|$)/u.exec(raw)
  if (frontmatter === null) throw new Error('dsh-better-subagent: SKILL.md requires YAML frontmatter.')
  const metadata = parseYaml(frontmatter[1])
  ctx.effect(() => ctx.skills.register({
    name: metadata.name,
    description: metadata.description,
    source: 'bundled',
    path,
    resourceBase: { kind: 'directory', path: dirname(path) },
    content: raw.slice(frontmatter[0].length).trim(),
  }))
}
