/**
 * Tool Exports Index
 *
 * Centralized exports for all available tools (direct handlers)
 */

// Export direct tool handlers for use in MCP server and CLI
export {
  MANAGE_KNOWLEDGE_TOOL_NAME,
  MANAGE_KNOWLEDGE_TOOL_DESCRIPTION,
  MANAGE_KNOWLEDGE_TOOL_INPUT_SCHEMA,
  handleManageKnowledgeTool,
  type ManageKnowledgeInput,
} from './manage-knowledge';
