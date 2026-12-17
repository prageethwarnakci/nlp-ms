/**
 * Prompt file loading (YAML-frontmatter Markdown files).
 *
 * loadPromptFile is a generic internal-prompt-template loader reused by
 * src/core/providers/host-provider.ts — it is NOT part of the (removed)
 * shared prompt library REST/MCP feature.
 */

import * as fs from 'fs';

export interface PromptArgument {
  name: string;
  description?: string;
  required?: boolean;
}

export interface PromptMetadata {
  name: string;
  description: string;
  category?: string;
  arguments?: PromptArgument[];
}

export interface PromptFile {
  path: string; // Relative path within skill folder (e.g., "create-worktree.sh")
  content: string; // Base64-encoded file content
}

export interface Prompt {
  name: string;
  description: string;
  content: string;
  arguments?: PromptArgument[];
  source: 'built-in' | 'user';
  files?: PromptFile[];
}

/**
 * Parses YAML frontmatter with support for nested arguments array
 */
function parseYamlFrontmatter(yaml: string): Partial<PromptMetadata> {
  const metadata: Partial<PromptMetadata> = {};
  const lines = yaml.split('\n');
  let i = 0;

  while (i < lines.length) {
    const line = lines[i];

    // Check for arguments array start
    if (line.match(/^arguments:\s*$/)) {
      const args: PromptArgument[] = [];
      i++;

      // Parse array items (lines starting with "  - ")
      while (i < lines.length && lines[i].match(/^\s+-\s/)) {
        const arg: PromptArgument = { name: '' };

        // First line of array item: "  - name: value"
        const firstLineMatch = lines[i].match(/^\s+-\s+(\w+):\s*(.*)$/);
        if (firstLineMatch) {
          const [, key, value] = firstLineMatch;
          if (key === 'name') {
            arg.name = value.trim().replace(/^["']|["']$/g, '');
          } else if (key === 'description') {
            arg.description = value.trim().replace(/^["']|["']$/g, '');
          } else if (key === 'required') {
            arg.required = value.trim().toLowerCase() === 'true';
          }
        }
        i++;

        // Continue parsing properties of this array item (lines starting with "    ")
        while (i < lines.length && lines[i].match(/^\s{4,}\w+:/)) {
          const propMatch = lines[i].match(/^\s+(\w+):\s*(.*)$/);
          if (propMatch) {
            const [, key, value] = propMatch;
            if (key === 'name') {
              arg.name = value.trim().replace(/^["']|["']$/g, '');
            } else if (key === 'description') {
              arg.description = value.trim().replace(/^["']|["']$/g, '');
            } else if (key === 'required') {
              arg.required = value.trim().toLowerCase() === 'true';
            }
          }
          i++;
        }

        if (arg.name) {
          args.push(arg);
        }
      }

      if (args.length > 0) {
        metadata.arguments = args;
      }
    } else {
      // Simple key-value pair
      const match = line.match(/^([^:]+):\s*(.+)$/);
      if (match) {
        const [, key, value] = match;
        const cleanValue = value.trim().replace(/^["']|["']$/g, '');
        const trimmedKey = key.trim() as keyof PromptMetadata;
        if (trimmedKey !== 'arguments') {
          (metadata as Record<string, unknown>)[trimmedKey] = cleanValue;
        }
      }
      i++;
    }
  }

  return metadata;
}

/**
 * Loads and parses a prompt file with YAML frontmatter
 */
export function loadPromptFile(
  filePath: string,
  source: 'built-in' | 'user' = 'built-in',
  defaultName?: string
): Prompt {
  try {
    const content = fs.readFileSync(filePath, 'utf8');

    // Parse YAML frontmatter
    const frontmatterMatch = content.match(/^---\n([\s\S]*?)\n---\n([\s\S]*)$/);
    if (!frontmatterMatch) {
      throw new Error(
        `Invalid prompt file format: missing YAML frontmatter in ${filePath}`
      );
    }

    const [, frontmatterYaml, promptContent] = frontmatterMatch;

    // Parse YAML with support for arguments array
    const metadata = parseYamlFrontmatter(frontmatterYaml);

    // Use defaultName as fallback if frontmatter lacks name (for skill folders)
    if (!metadata.name && defaultName) {
      metadata.name = defaultName;
    }

    if (!metadata.name || !metadata.description) {
      throw new Error(
        `Missing required metadata in ${filePath}: name, description`
      );
    }

    return {
      name: metadata.name,
      description: metadata.description,
      content: promptContent.trim(),
      arguments: metadata.arguments,
      source,
    };
  } catch (error) {
    throw new Error(
      `Failed to load prompt file ${filePath}: ${error instanceof Error ? error.message : 'Unknown error'}`,
      { cause: error }
    );
  }
}
