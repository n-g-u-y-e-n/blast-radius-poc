// Minimal zero-dependency multi-document YAML loader for Backstage catalog-info.yaml files.
import { readFileSync, readdirSync } from 'node:fs';
import { join } from 'node:path';

export interface BackstageEntity {
  apiVersion: string;
  kind: 'System' | 'Component' | 'API' | 'Resource' | string;
  metadata: {
    name: string;
    namespace?: string;
    description?: string;
    annotations?: Record<string, string>;
  };
  spec: {
    type?: string;
    lifecycle?: string;
    owner?: string;
    system?: string;
    domain?: string;
    providesApis?: string[];
    consumesApis?: string[];
    dependsOn?: string[];
  };
  relations?: Array<{ type: string; targetRef: string }>;
}

function unquote(val: string): string {
  const trimmed = val.trim();
  if (
    (trimmed.startsWith('"') && trimmed.endsWith('"')) ||
    (trimmed.startsWith("'") && trimmed.endsWith("'"))
  ) {
    return trimmed.slice(1, -1);
  }
  return trimmed;
}

export function parseMultiDocYaml(content: string): BackstageEntity[] {
  const docs = content
    .split(/^---\s*$/m)
    .map((d) => d.trim())
    .filter(Boolean);

  const results: BackstageEntity[] = [];

  for (const doc of docs) {
    const rawLines = doc
      .split(/\r?\n/)
      .map((line) => line.replace(/\s+#.*$/, '')) // strip trailing comments
      .filter((line) => line.trim() !== '' && !line.trim().startsWith('#'));

    if (rawLines.length === 0) continue;

    const root: Record<string, any> = {};
    const stack: Array<{ indent: number; container: any; key?: string }> = [
      { indent: -1, container: root },
    ];

    for (let i = 0; i < rawLines.length; i++) {
      const line = rawLines[i];
      const indent = line.search(/\S/);
      const trimmed = line.trim();

      while (stack.length > 1 && indent <= stack[stack.length - 1].indent) {
        stack.pop();
      }
      const parent = stack[stack.length - 1];

      if (trimmed.startsWith('- ')) {
        const itemVal = unquote(trimmed.slice(2));
        if (Array.isArray(parent.container)) {
          parent.container.push(itemVal);
        } else if (parent.key && Array.isArray(parent.container[parent.key])) {
          parent.container[parent.key].push(itemVal);
        }
        continue;
      }

      const colonIdx = trimmed.indexOf(':');
      if (colonIdx === -1) continue;

      const key = trimmed.slice(0, colonIdx).trim();
      const rest = trimmed.slice(colonIdx + 1).trim();

      if (rest === '') {
        // Peek next line to decide whether nested value is an Array or Object
        const nextLine = rawLines[i + 1];
        const nextTrimmed = nextLine ? nextLine.trim() : '';
        const nextIndent = nextLine ? nextLine.search(/\S/) : indent;
        const child = nextIndent > indent && nextTrimmed.startsWith('- ') ? [] : {};
        parent.container[key] = child;
        stack.push({ indent, container: child, key });
      } else if (rest === '[]') {
        parent.container[key] = [];
      } else if (rest === '{}') {
        parent.container[key] = {};
      } else {
        parent.container[key] = unquote(rest);
      }
    }

    results.push(root as BackstageEntity);
  }

  return results;
}

export function loadCatalogDirectory(catalogDir: string): BackstageEntity[] {
  const files = readdirSync(catalogDir)
    .filter((f) => f.endsWith('.yaml') || f.endsWith('.yml'))
    .sort();
  const entities: BackstageEntity[] = [];
  for (const file of files) {
    const raw = readFileSync(join(catalogDir, file), 'utf8');
    entities.push(...parseMultiDocYaml(raw));
  }
  return entities;
}
