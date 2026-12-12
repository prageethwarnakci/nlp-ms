/**
 * Comprehensive Error Handling System for nlp-ms
 *
 * Provides centralized error handling, logging, and context management
 * with support for MCP protocol, CLI operations, and core functionality.
 */

import { McpError, ErrorCode } from '@modelcontextprotocol/sdk/types.js';
import { generateRequestId } from './request-id';
import {
  boundedErrorClass,
  MAX_LOGGED_ERROR_NAME_LENGTH,
  MAX_LOGGED_ERROR_TEXT_LENGTH,
  MAX_LOGGED_STACK_FRAMES,
  MAX_LOGGED_STACK_LENGTH
} from './unexpected-error';
import { safeErrorText, UNPRINTABLE } from './safe-error-text';
import { errorStackFrames, framesAfterHeader } from './stack-frames';
import { safeLogJson } from './safe-log-json';

/**
 * Error categories for systematic error classification
 */
export enum ErrorCategory {
  // Infrastructure errors
  KUBERNETES = 'kubernetes',
  NETWORK = 'network',
  AUTHENTICATION = 'authentication',
  AUTHORIZATION = 'authorization',
  
  // Application errors
  VALIDATION = 'validation',
  CONFIGURATION = 'configuration',
  OPERATION = 'operation',
  
  // External service errors
  AI_SERVICE = 'ai_service',
  STORAGE = 'storage',
  
  // Protocol errors
  MCP_PROTOCOL = 'mcp_protocol',
  CLI_INTERFACE = 'cli_interface',
  
  // System errors
  INTERNAL = 'internal',
  UNKNOWN = 'unknown'
}

/**
 * Error severity levels
 */
export enum ErrorSeverity {
  LOW = 'low',           // Non-critical, operation can continue
  MEDIUM = 'medium',     // Important but recoverable
  HIGH = 'high',         // Significant impact, requires attention
  CRITICAL = 'critical'  // System-threatening, immediate action required
}

/**
 * Error context interface for comprehensive error tracking
 */
export interface ErrorContext {
  // Operation details
  operation: string;
  component: string;
  
  // User context
  userId?: string;
  sessionId?: string;
  requestId?: string;
  
  // Technical context
  timestamp: Date;
  version: string;
  
  // Input context
  input?: unknown;
  parameters?: Record<string, unknown>;
  
  // Stack trace and debugging
  originalError?: Error;
  stackTrace?: string;
  
  // Recovery information
  suggestedActions?: string[];
  isRetryable?: boolean;
  retryCount?: number;
}

/**
 * Structured error class that extends native Error
 */
export class AppError extends Error {
  // Core identification
  public readonly id: string;
  public readonly code: string;
  public readonly category: ErrorCategory;
  public readonly severity: ErrorSeverity;
  
  // User-facing information
  public readonly userMessage?: string;
  public readonly technicalDetails?: string;
  
  // Context and debugging
  public readonly context: ErrorContext;
  
  // Timing
  public readonly timestamp: Date;
  
  // Recovery guidance
  public readonly suggestedActions: string[];
  public readonly isRetryable: boolean;
  
  // Chaining
  public readonly cause?: AppError;

  constructor(
    id: string,
    code: string,
    category: ErrorCategory,
    severity: ErrorSeverity,
    message: string,
    context: ErrorContext,
    timestamp: Date,
    suggestedActions: string[],
    isRetryable: boolean,
    userMessage?: string,
    technicalDetails?: string,
    cause?: AppError
  ) {
    super(message);
    this.name = 'AppError';
    this.id = id;
    this.code = code;
    this.category = category;
    this.severity = severity;
    this.context = context;
    this.timestamp = timestamp;
    this.suggestedActions = suggestedActions;
    this.isRetryable = isRetryable;
    this.userMessage = userMessage;
    this.technicalDetails = technicalDetails;
    this.cause = cause;
  }
}

/**
 * Log levels for structured logging
 */
export enum LogLevel {
  DEBUG = 'debug',
  INFO = 'info',
  WARN = 'warn',
  ERROR = 'error',
  FATAL = 'fatal'
}

/**
 * Structured log entry interface
 */
export interface LogEntry {
  level: LogLevel;
  timestamp: Date;
  message: string;
  component: string;
  operation?: string;
  requestId?: string;
  sessionId?: string;
  data?: Record<string, unknown>;
  error?: AppError;
  duration?: number;
}

/**
 * Logger interface for dependency injection
 */
export interface Logger {
  debug(message: string, data?: Record<string, unknown>): void;
  info(message: string, data?: Record<string, unknown>): void;
  warn(message: string, data?: Record<string, unknown>): void;
  error(message: string, error?: Error | AppError, data?: Record<string, unknown>): void;
  fatal(message: string, error?: Error | AppError, data?: Record<string, unknown>): void;
}

/** `read()`'s value, or undefined when it throws (a getter on an error that throws must not stop the line being logged). */
function readOrUndefined<T>(read: () => T): T | undefined {
  try {
    return read();
  } catch {
    return undefined;
  }
}

/**
 * Default console logger implementation
 */
export class ConsoleLogger implements Logger {
  private component: string;
  private minLevel: LogLevel;
  private write?: (line: string) => void;

  /**
   * `write`, when given, receives every line this logger emits instead of the console method of its level (the
   * knowledge-ingest Job worker keeps its lines on stdout, before its result line; GitHub issue #283).
   */
  constructor(component: string, minLevel: LogLevel = LogLevel.INFO, write?: (line: string) => void) {
    this.component = component;
    this.minLevel = minLevel;
    this.write = write;
  }

  private shouldLog(level: LogLevel): boolean {
    const levels = [LogLevel.DEBUG, LogLevel.INFO, LogLevel.WARN, LogLevel.ERROR, LogLevel.FATAL];
    return levels.indexOf(level) >= levels.indexOf(this.minLevel);
  }

  /**
   * A sink (or console method) that throws is the logger's problem and not the caller's: callers log from a `catch` and
   * answer after it (rest-api.ts), so the throw is swallowed and the line is lost. There is nowhere else to report it
   * (GitHub issue #565, review of PR #566).
   *
   * Only a synchronous throw is caught here, such as a custom sink's. A closed stdout or a broken pipe is not one: Node
   * reports a write to a broken pipe as an `'error'` event on `process.stdout`, asynchronously and not as a throw, so
   * this guard never sees it. `console.*` ignores that event by itself, but a sink that calls `process.stdout.write`, as
   * the knowledge-ingest worker's does, ends the process (exit status 1) unless the stream has an `'error'` listener. A
   * full pipe does not throw either: `write` returns false and the line is buffered.
   */
  private emit(consoleMethod: (line: string) => void, line: string): void {
    try {
      if (this.write) {
        this.write(line);
      } else {
        consoleMethod(line);
      }
    } catch {
      // Nothing to do: logging is best effort.
    }
  }

  private formatMessage(level: LogLevel, message: string, data?: Record<string, unknown>): string {
    const timestamp = new Date().toISOString();
    const baseMessage = `[${timestamp}] ${level.toUpperCase()} [${this.component}] ${messageText(message)}`;
    
    if (data) {
      return `${baseMessage} ${safeLogJson(data)}`;
    }
    
    return baseMessage;
  }

  debug(message: string, data?: Record<string, unknown>): void {
    if (this.shouldLog(LogLevel.DEBUG)) {
      this.emit(console.debug, this.formatMessage(LogLevel.DEBUG, message, data));
    }
  }

  info(message: string, data?: Record<string, unknown>): void {
    if (this.shouldLog(LogLevel.INFO)) {
      this.emit(console.info, this.formatMessage(LogLevel.INFO, message, data));
    }
  }

  warn(message: string, data?: Record<string, unknown>): void {
    if (this.shouldLog(LogLevel.WARN)) {
      this.emit(console.warn, this.formatMessage(LogLevel.WARN, message, data));
    }
  }

  error(message: string, error?: Error | AppError, data?: Record<string, unknown>): void {
    if (this.shouldLog(LogLevel.ERROR)) {
      this.emit(console.error, this.formatMessage(LogLevel.ERROR, message, this.withError(error, data)));
    }
  }

  fatal(message: string, error?: Error | AppError, data?: Record<string, unknown>): void {
    if (this.shouldLog(LogLevel.FATAL)) {
      this.emit(console.error, this.formatMessage(LogLevel.FATAL, message, this.withError(error, data)));
    }
  }

  /**
   * The data of an error or fatal line: the serialized error, then the caller's `data` (whose own `error` key wins, as it
   * always did). Spreading `data` reads its getters, so one that throws (or a revoked proxy) is written as
   * `[unprintable]` under `data` instead of leaving `logger.error`, which would skip the caller's answer (issue #565).
   */
  private withError(error: Error | AppError | undefined, data?: Record<string, unknown>): Record<string, unknown> | undefined {
    if (!error) return data;
    const serialized = this.serializeError(error);
    try {
      return { error: serialized, ...data };
    } catch {
      return { error: serialized, data: '[unprintable]' };
    }
  }

  /**
   * The `error` object of a log line: bounded, on one line and redacted, whatever was passed. Never throws, because a
   * caller's `catch` logs the error and then answers (rest-api.ts follows `logger.error` with `sendErrorResponse`), so a
   * revoked proxy or a getter that throws must not skip the answer (GitHub issue #534). Each field is read on its own: one
   * that cannot be read is replaced by a bounded description and the others are still logged.
   *
   * The message is cut at MAX_LOGGED_ERROR_TEXT_LENGTH. The stack is its frames only (`stackFramesText`), so the name and
   * message in its header never reach the log and a long message cannot push the frames out of the length bound. The field
   * names are the ones the line always carried.
   */
  private serializeError(error: Error | AppError): Record<string, unknown> {
    if (isAppError(error)) {
      return {
        id: boundedIdentifier(() => error.id),
        code: boundedIdentifier(() => error.code),
        category: boundedIdentifier(() => error.category),
        severity: boundedIdentifier(() => error.severity),
        message: boundedMessage(error),
        context: boundedContext(error)
      };
    }
    return describeNativeError(error);
  }
}

/** The message as text: `String` rather than a template literal, which throws for a Symbol; a `toString` that throws gives a fixed text (issue #565). */
function messageText(message: unknown): string {
  try {
    return String(message);
  } catch {
    return '[unprintable message]';
  }
}

/**
 * The name, message and frames-only stack of an error, each bounded and redacted; the fields of a native error in a log
 * line, and what `context.originalError` of an AppError is logged as (never its own enumerable properties, which can hold
 * a response body or a request header). Never throws.
 */
function describeNativeError(error: unknown): Record<string, unknown> {
  return {
    // error.name is writable: bounded, on one line and redacted like the name logUnexpectedError logs (issue #520).
    name: boundedErrorClass(error),
    message: boundedMessage(error),
    // V8 formats the stack lazily with the error's name, so a throwing `name` getter throws here too (issue #520).
    stack: readOrUndefined(() => stackFramesText(errorStackFrames(error as Error)))
  };
}

/** An AppError is told by its `category`; `in` throws on a revoked proxy and on a value that is not an object (neither is one). */
function isAppError(error: Error | AppError): error is AppError {
  return readOrUndefined(() => 'category' in error) === true;
}

/** The message of `error` at MAX_LOGGED_ERROR_TEXT_LENGTH, one line, redacted; the description of the value itself when it has no string message. */
function boundedMessage(error: unknown): string {
  try {
    const message = (error as { message?: unknown }).message;
    return safeErrorText(typeof message === 'string' ? message : error, MAX_LOGGED_ERROR_TEXT_LENGTH);
  } catch {
    return UNPRINTABLE;
  }
}

/** A string field of an AppError (id, code, category, severity), bounded like an error name; undefined when it is not a string or cannot be read. */
function boundedIdentifier(read: () => unknown): string | undefined {
  const value = readOrUndefined(read);
  return typeof value === 'string' ? safeErrorText(value, MAX_LOGGED_ERROR_NAME_LENGTH) : undefined;
}

/**
 * Frames (see errorStackFrames: each starts with a line break) as one line: at most MAX_LOGGED_STACK_FRAMES of them,
 * redacted, cut at MAX_LOGGED_STACK_LENGTH. Undefined when there are none.
 */
function stackFramesText(frames: string): string | undefined {
  if (frames === '') return undefined;
  return safeErrorText(frames.split('\n').slice(1, 1 + MAX_LOGGED_STACK_FRAMES).join('\n'), MAX_LOGGED_STACK_LENGTH);
}

/**
 * The frames of `context.stackTrace`, a string with no error beside it: the frames of `originalError` when the string is
 * its stack, or of a stack with an empty message (its header is `Error`, which is what `new Error().stack` gives in
 * node, or `Error: ` where a stack-trace hook formats it, as vitest's does). Anything else gives none: whose header it is cannot be told, so none of it is logged.
 */
function contextStackFrames(stackTrace: unknown, originalError: unknown): string | undefined {
  if (typeof stackTrace !== 'string') return undefined;
  const frames =
    originalError instanceof Error && originalError.stack === stackTrace
      ? errorStackFrames(originalError)
      : framesAfterHeader(stackTrace, 'Error') || framesAfterHeader(stackTrace, 'Error: ');
  return stackFramesText(frames);
}

/**
 * The context of an AppError with `stackTrace` replaced by its frames (or left out) and `originalError` by its bounded
 * description (`describeNativeError`). Each key is read on its own, so a getter that throws drops that field only; undefined
 * when the context itself cannot be read.
 */
function boundedContext(error: AppError): Record<string, unknown> | undefined {
  try {
    const context = error.context;
    const bounded: Record<string, unknown> = {};
    for (const key of Object.keys(context)) {
      if (key === 'stackTrace' || key === 'originalError') continue;
      const value = readOrUndefined(() => (context as unknown as Record<string, unknown>)[key]);
      if (value !== undefined) bounded[key] = value;
    }
    const originalError = readOrUndefined(() => context.originalError);
    if (originalError !== undefined) bounded.originalError = describeNativeError(originalError);
    const stackTrace = readOrUndefined(() => contextStackFrames(context.stackTrace, originalError));
    if (stackTrace !== undefined) bounded.stackTrace = stackTrace;
    return bounded;
  } catch {
    return undefined;
  }
}

/**
 * Error handler factory and utilities
 */
export class ErrorHandler {
  private static logger: Logger = new ConsoleLogger('ErrorHandler');

  /**
   * Set custom logger implementation
   */
  static setLogger(logger: Logger): void {
    this.logger = logger;
  }

  /**
   * Generate unique request ID
   */
  static generateRequestId(): string {
    return generateRequestId('req');
  }

  /**
   * Create comprehensive AppError from various error sources
   */
  static createError(
    category: ErrorCategory,
    severity: ErrorSeverity,
    message: string,
    context: Partial<ErrorContext>,
    originalError?: Error
  ): AppError {
    const errorId = `err_${Date.now()}_${Math.random().toString(36).substr(2, 9)}`;
    const timestamp = new Date();

    const fullContext: ErrorContext = {
      operation: context.operation || 'unknown',
      component: context.component || 'unknown',
      timestamp,
      version: process.env.npm_package_version || '0.1.0',
      originalError,
      stackTrace: originalError?.stack || new Error().stack,
      isRetryable: context.isRetryable || false,
      retryCount: context.retryCount || 0,
      ...context
    };

    const suggestedActions = context.suggestedActions || this.getDefaultSuggestedActions(category);

    const appError = new AppError(
      errorId,
      this.generateErrorCode(category, severity),
      category,
      severity,
      message,
      fullContext,
      timestamp,
      suggestedActions,
      fullContext.isRetryable || false,
      this.getUserFriendlyMessage(category),
      originalError?.message,
      undefined // Don't wrap the original error to prevent circular references
    );

    // Log the error
    this.logger.error(`Error created: ${message}`, appError, {
      category,
      severity,
      operation: fullContext.operation,
      component: fullContext.component
    });

    return appError;
  }

  /**
   * Convert AppError to McpError for MCP protocol
   */
  static toMcpError(appError: AppError): McpError {
    const errorCode = this.mapToMcpErrorCode(appError.category);
    const message = `${appError.message}${appError.technicalDetails ? ` - ${appError.technicalDetails}` : ''}`;
    
    return new McpError(errorCode, message);
  }

  /**
   * Handle error with automatic logging and context enhancement
   */
  static handleError(
    error: Error | AppError,
    context: Partial<ErrorContext>,
    options: {
      rethrow?: boolean;
      convertToMcp?: boolean;
      logLevel?: LogLevel;
    } = {}
  ): AppError | McpError {
    let appError: AppError;

    if ('category' in error) {
      // Already an AppError. Merge in the newly-supplied context rather than
      // discarding it — previously reused `error` as-is, so re-catching an
      // AppError deeper in a call stack and calling handleError() again to
      // enrich its context (e.g. {component: 'outer', operation: 'X'}) had
      // no effect; only the innermost catch site's context ever survived
      // (cross-agent review CR-008, 2026-07-28). New fields win on conflict,
      // consistent with createError's own context-merge order below.
      appError = new AppError(
        error.id,
        error.code,
        error.category,
        error.severity,
        error.message,
        { ...error.context, ...context },
        error.timestamp,
        error.suggestedActions,
        error.isRetryable,
        error.userMessage,
        error.technicalDetails,
        error.cause
      );
    } else {
      // Convert native Error to AppError
      appError = this.createError(
        this.categorizeError(error),
        this.assessSeverity(error),
        error.message,
        context,
        error
      );
    }

    // Log the handled error - always use error() method for proper error typing
    this.logger.error(`Error handled in ${context.component || 'unknown'}`, appError);

    if (options.convertToMcp) {
      const mcpError = this.toMcpError(appError);
      if (options.rethrow) {
        throw mcpError;
      }
      return mcpError;
    }

    if (options.rethrow) {
      throw appError;
    }

    return appError;
  }

  /**
   * Wrap operation with error handling
   */
  static async withErrorHandling<T>(
    operation: () => Promise<T>,
    context: Partial<ErrorContext>,
    options: {
      retryCount?: number;
      convertToMcp?: boolean;
    } = {}
  ): Promise<T> {
    const maxRetries = options.retryCount || 0;
    let lastError: Error;

    for (let attempt = 0; attempt <= maxRetries; attempt++) {
      try {
        this.logger.debug(`Executing operation: ${context.operation}`, {
          attempt: attempt + 1,
          maxRetries: maxRetries + 1
        });

        return await operation();
      } catch (error) {
        lastError = error as Error;
        
        const enhancedContext = {
          ...context,
          retryCount: attempt,
          isRetryable: attempt < maxRetries
        };

        const appError = this.handleError(lastError, enhancedContext, {
          logLevel: attempt < maxRetries ? LogLevel.WARN : LogLevel.ERROR
        }) as AppError;

        // Retry if we haven't exceeded max retries and the error is retryable
        // For retry logic, we consider errors retryable by default unless explicitly marked as not retryable
        const shouldRetry = attempt < maxRetries && (appError.isRetryable || enhancedContext.isRetryable);
        
        if (shouldRetry) {
          this.logger.info(`Retrying operation: ${context.operation}`, {
            attempt: attempt + 1,
            maxRetries: maxRetries + 1,
            reason: appError.message
          });
          continue;
        }

        // Final attempt failed or not retryable
        if (options.convertToMcp) {
          throw this.toMcpError(appError);
        }
        throw appError;
      }
    }

    // This should never be reached, but TypeScript requires it
    throw lastError!;
  }

  private static generateErrorCode(category: ErrorCategory, severity: ErrorSeverity): string {
    const categoryCode = category.toUpperCase().replace('_', '');
    const severityCode = severity.charAt(0).toUpperCase();
    const timestamp = Date.now().toString().slice(-6);
    const random = Math.random().toString(36).substring(2, 5);
    return `${categoryCode}_${severityCode}_${timestamp}_${random}`;
  }

  private static mapToMcpErrorCode(category: ErrorCategory): ErrorCode {
    switch (category) {
      case ErrorCategory.VALIDATION:
        return ErrorCode.InvalidParams;
      case ErrorCategory.AUTHENTICATION:
      case ErrorCategory.AUTHORIZATION:
        // MCP's ErrorCode enum (JSON-RPC based) has no dedicated auth code —
        // InvalidParams previously used here tells the client "fix your
        // parameters", which is misleading for a credentials problem.
        // InvalidRequest ("this request cannot be processed as sent") is the
        // closer fit of the available codes (cross-agent review CR-008,
        // 2026-07-28).
        return ErrorCode.InvalidRequest;
      case ErrorCategory.MCP_PROTOCOL:
        return ErrorCode.MethodNotFound;
      case ErrorCategory.OPERATION:
      case ErrorCategory.CLI_INTERFACE:
        return ErrorCode.InvalidRequest;
      default:
        return ErrorCode.InternalError;
    }
  }

  private static categorizeError(error: Error): ErrorCategory {
    const message = error.message.toLowerCase();
    
    if (message.includes('kubeconfig') || message.includes('kubernetes')) {
      return ErrorCategory.KUBERNETES;
    }
    if (message.includes('network') || message.includes('connection')) {
      return ErrorCategory.NETWORK;
    }
    if (message.includes('authentication') || message.includes('unauthorized')) {
      return ErrorCategory.AUTHENTICATION;
    }
    if (message.includes('ai') || message.includes('api key invalid') || message.includes('model')) {
      return ErrorCategory.AI_SERVICE;
    }
    if (message.includes('validation') || message.includes('invalid')) {
      return ErrorCategory.VALIDATION;
    }
    
    return ErrorCategory.UNKNOWN;
  }

  private static assessSeverity(error: Error): ErrorSeverity {
    const message = error.message.toLowerCase();
    
    if (message.includes('critical') || message.includes('fatal')) {
      return ErrorSeverity.CRITICAL;
    }
    if (message.includes('authentication') || message.includes('authorization')) {
      return ErrorSeverity.HIGH;
    }
    if (message.includes('validation') || message.includes('invalid')) {
      return ErrorSeverity.MEDIUM;
    }
    
    return ErrorSeverity.LOW;
  }

  private static getUserFriendlyMessage(category: ErrorCategory): string {
    switch (category) {
      case ErrorCategory.KUBERNETES:
        return 'Unable to connect to Kubernetes cluster. Please check your kubeconfig and cluster connectivity.';
      case ErrorCategory.AUTHENTICATION:
        return 'Authentication failed. Please verify your credentials.';
      case ErrorCategory.VALIDATION:
        return 'Input validation failed. Please check your parameters and try again.';
      case ErrorCategory.AI_SERVICE:
        return 'AI service is temporarily unavailable. Please try again later.';
      default:
        return 'An unexpected error occurred. Please try again or contact support.';
    }
  }

  private static getDefaultSuggestedActions(category: ErrorCategory): string[] {
    switch (category) {
      case ErrorCategory.KUBERNETES:
        return [
          'Verify kubeconfig file exists and is valid',
          'Check cluster connectivity with kubectl cluster-info',
          'Ensure proper authentication credentials'
        ];
      case ErrorCategory.VALIDATION:
        return [
          'Review input parameters for correct format',
          'Check required fields are provided',
          'Verify data types match expected schema'
        ];
      case ErrorCategory.AI_SERVICE:
        return [
          'Check AI provider API key environment variable is set',
          'Verify API key is valid and has sufficient credits',
          'Try again after a short delay'
        ];
      default:
        return [
          'Try the operation again',
          'Check system logs for more details',
          'Contact support if problem persists'
        ];
    }
  }

  private static wrapNativeError(error: Error): AppError {
    const errorId = `err_${Date.now()}_${Math.random().toString(36).substr(2, 9)}`;
    const timestamp = new Date();
    const category = this.categorizeError(error);
    const severity = this.assessSeverity(error);

    const context: ErrorContext = {
      operation: 'error_wrapping',
      component: 'ErrorHandler',
      timestamp,
      version: process.env.npm_package_version || '0.1.0',
      originalError: error,
      stackTrace: error.stack,
      isRetryable: false,
      retryCount: 0
    };

    const appError = new AppError(
      errorId,
      this.generateErrorCode(category, severity),
      category,
      severity,
      error.message,
      context,
      timestamp,
      this.getDefaultSuggestedActions(category),
      false,
      this.getUserFriendlyMessage(category),
      error.message,
      undefined // No cause to prevent circular reference
    );

    return appError;
  }
}