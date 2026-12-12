#!/usr/bin/env node
//
// Seeds a Taskmaster tag directly from an OpenSpec change's tasks.md,
// bypassing parse_prd/expand_task -- Taskmaster's only two task-creation
// tools in this project's MCP surface, and both make their own paid LLM
// call. Hybrid workflow (2026-07-28): OpenSpec's `/opsx:propose` authors the
// spec + tasks.md for free (plain CLI, no extra AI round trip); this script
// mechanically loads that checklist into .taskmaster/tasks.json's
// tag/task/subtask shape so Taskmaster's dependency graph and `next_task`
// resolution become available for that work without paying for a second
// AI-driven task-generation pass.
//
// Usage:
//   node scripts/openspec-to-taskmaster.js <change-name> [--tag <tag-name>]
//
// <change-name> must have an existing openspec/changes/<change-name>/tasks.md
// (written by /opsx:propose or /opsx:update). --tag defaults to <change-name>.
// Refuses to run if the target tag already exists, to avoid clobbering it.

const fs = require('fs');
const path = require('path');

const changeName = process.argv[2];
if (!changeName) {
  console.error('Usage: node scripts/openspec-to-taskmaster.js <change-name> [--tag <tag-name>]');
  process.exit(1);
}
const tagFlagIndex = process.argv.indexOf('--tag');
const tag = tagFlagIndex !== -1 ? process.argv[tagFlagIndex + 1] : changeName;

const tasksMdPath = path.join('openspec', 'changes', changeName, 'tasks.md');
if (!fs.existsSync(tasksMdPath)) {
  console.error(`Not found: ${tasksMdPath}`);
  process.exit(1);
}

// Matches the spec-driven schema's tasks.md template:
//   ## 1. Group Name
//   - [ ] 1.1 Task description
//   - [x] 1.2 Task description
const groupHeaderRe = /^##\s+(\d+)\.\s+(.+)$/;
const itemRe = /^-\s+\[( |x|X)\]\s+(\d+)\.(\d+)\s+(.+)$/;

const lines = fs.readFileSync(tasksMdPath, 'utf8').split('\n');
const tasks = [];
let currentGroup = null;

for (const line of lines) {
  const groupMatch = line.match(groupHeaderRe);
  if (groupMatch) {
    const [, num, title] = groupMatch;
    currentGroup = {
      id: Number(num),
      title: title.trim(),
      description: title.trim(),
      details: '',
      testStrategy: '',
      priority: 'medium',
      dependencies: [],
      status: 'pending',
      subtasks: [],
    };
    tasks.push(currentGroup);
    continue;
  }
  const itemMatch = line.match(itemRe);
  if (itemMatch && currentGroup) {
    const [, checked, , subNum, text] = itemMatch;
    currentGroup.subtasks.push({
      id: Number(subNum),
      title: text.trim(),
      description: text.trim(),
      status: checked.toLowerCase() === 'x' ? 'done' : 'pending',
      dependencies: [],
      details: '',
    });
  }
}

if (tasks.length === 0) {
  console.error(`No "## N. Group" / "- [ ] N.M ..." items found in ${tasksMdPath} -- nothing to seed.`);
  process.exit(1);
}

for (const t of tasks) {
  if (t.subtasks.length > 0 && t.subtasks.every((s) => s.status === 'done')) {
    t.status = 'done';
  }
}

const tasksJsonPath = path.join('.taskmaster', 'tasks', 'tasks.json');
const data = JSON.parse(fs.readFileSync(tasksJsonPath, 'utf8'));

if (data[tag]) {
  console.error(`Tag "${tag}" already exists in tasks.json -- aborting to avoid overwriting. Pass --tag <other-name>.`);
  process.exit(1);
}

data[tag] = {
  tasks,
  metadata: {
    version: '1.0.0',
    lastModified: new Date().toISOString(),
    taskCount: tasks.length,
    completedCount: tasks.filter((t) => t.status === 'done').length,
    tags: [tag],
    source: `openspec:${changeName}`,
  },
};

fs.writeFileSync(tasksJsonPath, JSON.stringify(data, null, 2) + '\n');
console.log(`Seeded Taskmaster tag "${tag}" with ${tasks.length} task group(s) from openspec/changes/${changeName}/tasks.md`);
