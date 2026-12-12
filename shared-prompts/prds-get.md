---
name: prds-get
description: Fetch all open GitLab issues from this project that have the 'PRD' label
category: project-management
---

# Get All PRDs

Fetch all open GitLab issues from this project that have the 'PRD' label.

**Note**: If any `glab` command fails with "command not found", inform the user that the GitLab CLI is required and provide the installation link: https://gitlab.com/gitlab-org/cli (e.g. `brew install glab`).

## Process

1. **Fetch Issues**: Use the GitLab CLI to get all open issues with the PRD label
   ```bash
   glab issue list --label PRD --output json
   ```
   Open is the default state for `glab issue list` (no `--state` flag needed — use `-c/--closed` or `-A/--all` to widen the filter). `--output json` returns the full issue objects (number, title, URL, labels, assignees, timestamps, etc.); unlike `gh issue list --json <fields>`, `glab` does not support selecting individual fields.

2. **Format Results**: Present the issues in a clear, organized format showing:
   - Issue number and title
   - Creation and last update dates  
   - Current assignees (if any)
   - Direct link to the issue
   - PRD file link (if available in issue description)

3. **Meaningful Categorization**: Group PRDs by their actual purpose and impact, not generic labels:
   - **Architecture & Infrastructure**: Core system changes, API designs, major refactors
   - **User Experience**: Features that directly impact how users interact with the system
   - **Developer Experience**: Tools, workflows, testing, documentation that help developers
   - **AI & Intelligence**: Machine learning, AI-powered features, recommendation engines
   - **Operations & Monitoring**: Deployment, scaling, observability, performance
   - **Integration & Extensibility**: Third-party integrations, plugin systems, APIs
   
   Each category should briefly explain what the PRDs in that group will accomplish for users or the system.

4. **Priority Analysis**: If multiple PRDs exist, help identify:
   - Which PRDs are most recently updated or have active discussion
   - Which PRDs have dependencies on other PRDs
   - Which PRDs are foundational vs. incremental improvements
   - Which PRDs might be blocked or need clarification

5. **Next Steps Suggestion**: Based on the PRD list, suggest logical next actions:
   - Which PRD to work on next based on dependencies and impact
   - PRDs that need attention, updates, or clarification
   - Opportunities for parallel work on independent PRDs

This provides a complete view of all active product requirements and helps with project planning and prioritization.
