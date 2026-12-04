import React, { useState, useMemo } from "react";
import ReactMarkdown, { type Components } from "react-markdown";
import remarkGfm from "remark-gfm";
import { SpeakButton } from "./VoiceButton";
import { Bot, Copy, Check, ShieldAlert, Send, FileText, File, Lock, ShieldCheck, Zap, ClipboardPaste, Scale, ExternalLink } from "lucide-react";
import { PrivacyIndicator, PrivacyLevel } from "./PrivacyIndicator";
import { useChatStore } from "@/stores";
import type { FileAttachment, Citation, RateLimitInfo } from "@/types";
import { quotaUsed } from "@/services/quota";
import { splitMarkdownBlocks } from "@/utils/markdown-blocks";

const REMARK_PLUGINS = [remarkGfm];

const MARKDOWN_COMPONENTS: Components = {
  code: ({ className, children, ...props }) => {
    const isInline = !className;
    return isInline ? (
      <code className="bg-[hsl(var(--secondary))] px-1.5 py-0.5 rounded-md text-[13px] font-medium" {...props}>
        {children}
      </code>
    ) : (
      <code className={className} {...props}>
        {children}
      </code>
    );
  },
  a: ({ children, href }) => (
    <a
      href={href}
      className="text-[hsl(var(--primary))] font-medium hover:underline decoration-[hsl(var(--primary)/0.3)] underline-offset-2"
      target="_blank"
      rel="noreferrer"
    >
      {children}
    </a>
  ),
  blockquote: ({ children }) => (
    <blockquote className="border-l-4 border-[hsl(var(--primary)/0.3)] pl-4 italic text-[hsl(var(--muted-foreground))]">
      {children}
    </blockquote>
  ),
};

const MemoizedMarkdownBlock = React.memo(function MemoizedMarkdownBlock({
  content,
}: {
  content: string;
}) {
  return (
    <ReactMarkdown remarkPlugins={REMARK_PLUGINS} components={MARKDOWN_COMPONENTS}>
      {content}
    </ReactMarkdown>
  );
});

// Backend privacy modes for personas
export type BackendPrivacyMode = 'local' | 'hybrid' | 'cloud' | 'normattiva';

interface MessageBubbleProps {
  id?: string;
  role: "user" | "assistant";
  content: string;
  timestamp?: Date;
  isStreaming?: boolean;
  personaName?: string;
  personaIcon?: string;
  personaBackendMode?: BackendPrivacyMode; // Persona's LLM backend privacy mode
  privacyLevel?: PrivacyLevel;
  piiTypesDetected?: string[];
  approvalStatus?: 'pending' | 'approved' | 'rejected';
  onOpenCanvas?: (messageId: string | undefined, content: string) => void;
  /** Linked canvas document ID */
  canvasDocId?: string;
  /** If set, this message was routed to canvas */
  canvasDocTitle?: string;
  /** Conversational intro text that precedes the canvas content (shown in chat) */
  canvasIntro?: string;
  onViewCanvas?: (docId: string) => void;
  attachments?: FileAttachment[];
  /** Whether this response was enhanced by cloud delegation */
  cloudAssisted?: boolean;
  /** Normattiva legal citations (from x_normattiva.citations) — rendered as chips (B1) */
  citations?: Citation[];
  /** Estimated EUR cost of this response (from x_normattiva.cost_estimate_eur) (B1) */
  costEstimateEur?: number;
  /** Concept IDs consulted from the tax knowledge base (Sources strip) */
  consultedConceptIds?: string[];
  /** Concept metadata for the Sources strip (term + definition for tooltip) */
  consultedConcepts?: { term: string; definition: string; box_number?: string | null; applicable_year?: number | null }[];
  /** Per-account quota (from the X-RateLimit-* headers) — "used this month" line (C2) */
  quota?: RateLimitInfo;
}

// Helper to get privacy icon for backend mode
function getBackendPrivacyIcon(mode?: BackendPrivacyMode): { icon: React.ReactNode; label: string; color: string } {
  switch (mode) {
    case 'local':
      return { icon: <Lock className="h-3 w-3" />, label: 'Local (Built-in)', color: 'text-[hsl(var(--status-safe))]' };
    case 'hybrid':
      return { icon: <ShieldCheck className="h-3 w-3" />, label: 'Hybrid (Anonymized)', color: 'text-[hsl(var(--primary))]' };
    case 'normattiva':
      return { icon: <Scale className="h-3 w-3" />, label: 'Normattiva NLP Cloud', color: 'text-[hsl(var(--status-caution))]' };
    case 'cloud':
    default:
      return { icon: <Zap className="h-3 w-3" />, label: 'Cloud (Nebius)', color: 'text-[hsl(var(--status-caution))]' };
  }
}

// Attachment helpers for inline rendering in user messages
function getAttachmentIcon(fileType: FileAttachment['fileType']) {
  switch (fileType) {
    case 'pdf':
      return File;
    case 'docx':
    case 'doc':
    case 'md':
    case 'txt':
    default:
      return FileText;
  }
}

function getAttachmentBadgeStyle(fileType: FileAttachment['fileType']): string {
  switch (fileType) {
    case 'pdf':
      return 'bg-red-500/10 text-red-500';
    case 'docx':
    case 'doc':
      return 'bg-blue-500/10 text-blue-500';
    case 'md':
      return 'bg-green-500/10 text-green-500';
    case 'txt':
    default:
      return 'bg-[hsl(var(--muted-foreground)/0.1)] text-[hsl(var(--muted-foreground))]';
  }
}

function formatAttachmentSize(bytes: number): string {
  if (bytes < 1024) return bytes + ' B';
  if (bytes < 1024 * 1024) return (bytes / 1024).toFixed(1) + ' KB';
  return (bytes / (1024 * 1024)).toFixed(1) + ' MB';
}

// Parse content to extract thinking blocks
function parseThinkingContent(content: string): { thinking: string | null; mainContent: string } {
  const thinkRegex = /<think>([\s\S]*?)<\/think>/gi;
  const matches = content.match(thinkRegex);

  if (!matches) {
    return { thinking: null, mainContent: content };
  }

  // Extract thinking content (combine multiple blocks if any)
  const thinkingParts: string[] = [];
  matches.forEach((match) => {
    const innerContent = match.replace(/<\/?think>/gi, "").trim();
    if (innerContent) {
      thinkingParts.push(innerContent);
    }
  });

  // Remove thinking blocks from main content
  const mainContent = content.replace(thinkRegex, "").trim();

  return {
    thinking: thinkingParts.length > 0 ? thinkingParts.join("\n\n") : null,
    mainContent,
  };
}

export const MessageBubble = React.memo(function MessageBubble({
  id,
  role,
  content,
  isStreaming,
  personaName,
  personaIcon,
  personaBackendMode,
  privacyLevel,
  piiTypesDetected,
  approvalStatus,
  onOpenCanvas,
  canvasDocId,
  canvasDocTitle,
  canvasIntro,
  onViewCanvas,
  attachments,
  cloudAssisted,
  citations,
  costEstimateEur,
  consultedConceptIds,
  consultedConcepts,
  quota,
}: MessageBubbleProps) {
  const isUser = role === "user";
  const [copied, setCopied] = useState(false);
  const [showThinking, setShowThinking] = useState(false);
  const approveMessage = useChatStore((s) => s.approveMessage);
  const backendPrivacy = getBackendPrivacyIcon(personaBackendMode);

  const { thinking, mainContent } = useMemo(
    () => parseThinkingContent(content),
    [content]
  );

  const streamedBlocks = useMemo(
    () => (isStreaming ? splitMarkdownBlocks(mainContent) : null),
    [isStreaming, mainContent]
  );

  const handleCopy = () => {
    navigator.clipboard.writeText(mainContent);
    setCopied(true);
    setTimeout(() => setCopied(false), 2000);
  };

  const handleApprove = async () => {
    if (id) {
      await approveMessage(id);
    }
  };

  return (
    <div
      data-testid={isUser ? "message-user" : "message-assistant"}
      data-role={role}
      className={`group relative flex gap-4 ${isUser ? "flex-row-reverse" : "flex-row"}`}
    >
      {/* Avatar */}
      {!isUser && (
        <div className="flex-shrink-0">
          <div className="flex h-10 w-10 items-center justify-center rounded-xl bg-gradient-to-br from-[hsl(var(--secondary))] to-[hsl(var(--muted))] shadow-sm text-lg">
            {personaIcon ? <span>{personaIcon}</span> : <Bot className="h-5 w-5 text-[hsl(var(--muted-foreground))]" />}
          </div>
        </div>
      )}

      {/* Content Container */}
      <div className={`flex flex-col max-w-[85%] ${isUser ? "items-end" : "items-start"}`}>

        {/* User Bubble (Right) */}
        {isUser ? (
          <div className="flex flex-col items-end gap-1">
            <div className={`group/user relative transition-all ${approvalStatus === 'pending'
                ? "max-w-[75%] ml-auto px-4 py-2.5 rounded-2xl rounded-tr-sm bg-[hsl(var(--status-caution-bg))] border border-[hsl(var(--status-caution-border))] text-[hsl(var(--foreground))] text-sm leading-relaxed"
                : "max-w-[75%] ml-auto px-4 py-2.5 rounded-2xl rounded-tr-sm bg-[hsl(var(--primary)/0.15)] border border-[hsl(var(--primary)/0.2)] text-[hsl(var(--foreground))] text-sm leading-relaxed"
              }`}>
              {/* Attachment cards */}
              {attachments && attachments.length > 0 && (
                <div className="flex flex-col gap-1.5 mb-2">
                  {attachments.map((att) => {
                    const IconComp = getAttachmentIcon(att.fileType);
                    const badgeStyle = getAttachmentBadgeStyle(att.fileType);
                    return (
                      <div
                        key={att.id}
                        className="flex items-center gap-2 px-2.5 py-1.5 rounded-lg border border-[hsl(var(--primary)/0.15)] bg-[hsl(var(--primary)/0.05)]"
                      >
                        <div className="flex items-center justify-center h-7 w-7 rounded-md bg-[hsl(var(--secondary))] flex-shrink-0">
                          <IconComp className="h-3.5 w-3.5 text-[hsl(var(--muted-foreground))]" />
                        </div>
                        <div className="flex-1 min-w-0">
                          <div className="flex items-center gap-1.5">
                            <span className="text-[12px] font-medium text-[hsl(var(--foreground))] truncate">
                              {att.filename}
                            </span>
                            <span className={`inline-flex items-center px-1 py-0.5 rounded text-[9px] font-semibold uppercase ${badgeStyle}`}>
                              {att.fileType}
                            </span>
                            {att.isFormFill && (
                              <span className="inline-flex items-center gap-0.5 px-1.5 py-0.5 rounded text-[9px] font-semibold bg-[hsl(var(--violet)/0.1)] text-[hsl(var(--violet))]">
                                <ClipboardPaste className="h-2.5 w-2.5" />
                                Form Fill
                              </span>
                            )}
                          </div>
                          <span className="text-[10px] text-[hsl(var(--muted-foreground)/0.5)]">
                            {formatAttachmentSize(att.fileSize)}
                          </span>
                        </div>
                      </div>
                    );
                  })}
                </div>
              )}
              {mainContent}
              {/* Copy button for user messages */}
              <button
                onClick={handleCopy}
                className="absolute -bottom-2 -left-2 p-1 rounded-md bg-[hsl(var(--card))] border border-[hsl(var(--border))] text-[hsl(var(--muted-foreground))] hover:text-[hsl(var(--foreground))] opacity-0 group-hover/user:opacity-100 transition-opacity shadow-sm"
                title="Copy message"
              >
                {copied ? <Check className="h-3 w-3 text-[hsl(var(--primary))]" /> : <Copy className="h-3 w-3" />}
              </button>
            </div>
            {privacyLevel && (
              <PrivacyIndicator level={privacyLevel} piiTypesDetected={piiTypesDetected} />
            )}

            {/* Approval UI for User Message (e.g. proposed prompt to send) */}
            {approvalStatus === 'pending' && (
              <div className="bg-[hsl(var(--card))] border border-[hsl(var(--status-caution-border))] rounded-lg p-3 mt-1 shadow-sm w-full max-w-md">
                <div className="flex items-start gap-2 mb-2">
                  <ShieldAlert className="text-[hsl(var(--status-caution))] shrink-0" size={16} />
                  <div className="text-xs text-[hsl(var(--foreground-muted))]">
                    <strong>Approval Required:</strong> The Local LLM anonymized this request. Review the content above before sending to Cloud.
                  </div>
                </div>
                <div className="flex gap-2 justify-end">
                  <button className="px-3 py-1.5 text-xs font-medium text-[hsl(var(--foreground-muted))] hover:bg-[hsl(var(--accent))] rounded transition-colors">
                    Edit
                  </button>
                  <button
                    onClick={handleApprove}
                    className="flex items-center gap-1.5 px-3 py-1.5 text-xs font-medium bg-[hsl(var(--status-caution))] hover:bg-[hsl(var(--status-caution)/0.85)] text-white rounded transition-colors shadow-sm"
                  >
                    <Send size={12} />
                    Approve & Send
                  </button>
                </div>
              </div>
            )}
          </div>
        ) : (
          /* Assistant Content (Left) */
          <div className="max-w-[85%] rounded-2xl rounded-tl-sm bg-[hsl(var(--surface-2))] border border-[hsl(var(--border))] text-[hsl(var(--foreground))] text-sm leading-relaxed w-full overflow-hidden">
            {/* Persona Name + Privacy Badge */}
            <div className="flex items-center gap-2 px-4 pt-3 pb-2">
              <span className="font-semibold text-[13px] text-[hsl(var(--foreground)/0.9)]">
                {personaName || "Assistant"}
              </span>
              {personaBackendMode && (
                <span
                  className={`text-xs ${backendPrivacy.color} opacity-80`}
                  title={backendPrivacy.label}
                >
                  {backendPrivacy.icon}
                </span>
              )}
              {cloudAssisted && (
                <span
                  className="text-[10px] px-1.5 py-0.5 rounded-full bg-[hsl(var(--primary)/0.1)] text-[hsl(var(--primary))] font-medium"
                  title="This response was enhanced with cloud AI (your data was anonymized)"
                >
                  cloud-assisted
                </span>
              )}
            </div>

            {/* Thinking block — foldable */}
            {thinking && (
              <div className="mx-4 mb-2">
                <button
                  onClick={() => setShowThinking(v => !v)}
                  className="flex items-center gap-1.5 text-[11px] text-[hsl(var(--muted-foreground)/0.6)] hover:text-[hsl(var(--muted-foreground))] transition-colors"
                >
                  <svg
                    xmlns="http://www.w3.org/2000/svg"
                    width="12" height="12"
                    viewBox="0 0 24 24" fill="none"
                    stroke="currentColor" strokeWidth="2"
                    strokeLinecap="round" strokeLinejoin="round"
                    style={{ transform: showThinking ? 'rotate(90deg)' : 'rotate(0deg)', transition: 'transform 150ms' }}
                  >
                    <polyline points="9 18 15 12 9 6" />
                  </svg>
                  <span>{showThinking ? 'Hide' : 'Show'} thinking</span>
                </button>
                {showThinking && (
                  <div className="mt-1.5 rounded-lg bg-[hsl(var(--muted)/0.4)] border border-[hsl(var(--border)/0.5)] px-3 py-2 text-[11.5px] text-[hsl(var(--muted-foreground)/0.7)] font-mono leading-relaxed whitespace-pre-wrap max-h-60 overflow-y-auto">
                    {thinking}
                  </div>
                )}
              </div>
            )}

            {/* Canvas-routed message: show intro prose + inline canvas link */}
            {canvasDocTitle ? (
              <>
                {/* Intro text (conversational part before the structured content) */}
                {canvasIntro && (
                  <div className="px-4 pb-2 prose prose-neutral dark:prose-invert max-w-none prose-p:leading-relaxed prose-p:my-0 text-[13px]">
                    <ReactMarkdown remarkPlugins={REMARK_PLUGINS}>
                      {canvasIntro}
                    </ReactMarkdown>
                  </div>
                )}
                {/* Compact canvas reference pill */}
                <div className="mx-3 mb-3 flex items-center gap-3 px-3 py-2 rounded-xl
                  bg-[hsl(var(--violet)/0.07)] border border-[hsl(var(--violet)/0.2)]">
                  <FileText className="h-3.5 w-3.5 flex-shrink-0 text-[hsl(var(--violet))]" />
                  <p className="flex-1 min-w-0 text-[12px] font-medium text-[hsl(var(--foreground-muted))] truncate">
                    {canvasDocTitle}
                  </p>
                  {onViewCanvas && canvasDocId && (
                    <button
                      onClick={() => onViewCanvas(canvasDocId)}
                      className="flex-shrink-0 text-[11px] px-2.5 py-1 rounded-lg
                        bg-[hsl(var(--violet)/0.12)] text-[hsl(var(--violet))]
                        hover:bg-[hsl(var(--violet)/0.22)] transition-colors font-medium"
                    >
                      Open →
                    </button>
                  )}
                </div>
              </>
            ) : (
              <>
                {/* Markdown Content */}
                <div
                  data-testid="message-content"
                  className="px-4 pb-3 prose prose-neutral dark:prose-invert max-w-none prose-p:leading-relaxed prose-p:my-3 prose-headings:font-semibold prose-headings:mt-6 prose-headings:mb-3 prose-pre:bg-[hsl(var(--secondary))] prose-pre:border prose-pre:border-[hsl(var(--border)/0.5)] prose-pre:rounded-xl prose-pre:shadow-sm prose-code:text-[13px] prose-ul:my-3 prose-ol:my-3 prose-li:my-1"
                >
                  {streamedBlocks ? (
                    <>
                      {streamedBlocks.stableBlocks.map((block, idx) => (
                        <MemoizedMarkdownBlock key={idx} content={block} />
                      ))}
                      {streamedBlocks.activeBlock && (
                        <MemoizedMarkdownBlock content={streamedBlocks.activeBlock} />
                      )}
                    </>
                  ) : (
                    <MemoizedMarkdownBlock content={mainContent} />
                  )}
                </div>

                {/* Normattiva legal citations (B1) — clickable chips linking to the article/massima */}
                {citations && citations.length > 0 && (
                  <div
                    data-testid="message-citations"
                    className="flex flex-wrap gap-1.5 px-4 pb-2"
                  >
                    {citations.map((c, i) => (
                      <a
                        key={`${c.ref}-${i}`}
                        href={c.url}
                        target="_blank"
                        rel="noreferrer"
                        title={c.title}
                        className="inline-flex items-center gap-1 px-2 py-0.5 rounded-full text-[11px] font-medium
                          bg-[hsl(var(--primary)/0.08)] text-[hsl(var(--primary))] border border-[hsl(var(--primary)/0.2)]
                          hover:bg-[hsl(var(--primary)/0.15)] transition-colors"
                      >
                        <Scale className="h-3 w-3 flex-shrink-0" />
                        <span>{c.ref}</span>
                        <ExternalLink className="h-2.5 w-2.5 opacity-60" />
                      </a>
                    ))}
                  </div>
                )}

                {/* Cost footer (B1) — estimated EUR cost from x_normattiva.cost_estimate_eur */}
                {typeof costEstimateEur === "number" && (
                  <div
                    data-testid="message-cost"
                    className="px-4 pb-2 text-[11px] text-[hsl(var(--muted-foreground)/0.7)]"
                  >
                    Costo stimato: €{costEstimateEur.toFixed(4)}
                  </div>
                )}

                {/* Sources strip (tax-grounded responses) */}
                {!isStreaming && consultedConceptIds && consultedConceptIds.length > 0 && (
                  <div className="px-4 pb-2 flex flex-wrap items-center gap-1.5 text-[11px] text-[hsl(var(--muted-foreground))]">
                    <span className="font-semibold uppercase tracking-wider">Sources:</span>
                    {(consultedConcepts && consultedConcepts.length > 0
                      ? consultedConcepts
                      : (consultedConceptIds || []).map((id) => ({ term: id, definition: '', box_number: null, applicable_year: null }))
                    ).map((c, idx) => {
                      const yearStr = c.applicable_year ? ' (' + c.applicable_year + ')' : '';
                      const boxStr = c.box_number ? ' · ' + c.box_number : '';
                      return (
                        <span
                          key={idx}
                          className="inline-flex items-center px-2 py-0.5 rounded-full bg-[hsl(var(--primary)/0.08)] border border-[hsl(var(--primary)/0.2)] text-[hsl(var(--primary))] font-medium"
                          title={c.definition ? c.definition + boxStr + yearStr : (consultedConceptIds || [])[idx]}
                        >
                          {c.term}{yearStr}
                        </span>
                      );
                    })}
                  </div>
                )}

                {/* Quota footer (C2) — "N di M query usate questo mese" from X-RateLimit-* */}
                {quotaUsed(quota) !== undefined && (
                  <div
                    data-testid="message-quota"
                    className="px-4 pb-2 text-[11px] text-[hsl(var(--muted-foreground)/0.7)]"
                  >
                    {quotaUsed(quota)} di {quota?.limit} query usate questo mese
                  </div>
                )}

                {/* Action Buttons */}
                {!isStreaming && mainContent && (
                  <div className="flex flex-wrap items-center gap-3 px-4 pb-3">
                    <div className="flex items-center gap-1 opacity-0 group-hover:opacity-100 transition-opacity">
                      <SpeakButton text={mainContent} />
                      <button
                        onClick={handleCopy}
                        className="flex items-center gap-1.5 rounded-lg px-2.5 py-1.5 text-xs text-[hsl(var(--muted-foreground))] hover:bg-[hsl(var(--muted))] hover:text-[hsl(var(--foreground))] transition-colors"
                        title="Copy message"
                      >
                        {copied ? (
                          <>
                            <Check className="h-3.5 w-3.5 text-[hsl(var(--primary))]" />
                            <span>Copied!</span>
                          </>
                        ) : (
                          <>
                            <Copy className="h-3.5 w-3.5" />
                            <span>Copy</span>
                          </>
                        )}
                      </button>
                      {onOpenCanvas && (
                        <button
                          onClick={() => onOpenCanvas(id, mainContent)}
                          className="flex items-center gap-1.5 rounded-lg px-2.5 py-1.5 text-xs text-[hsl(var(--muted-foreground))] hover:bg-[hsl(var(--muted))] hover:text-[hsl(var(--primary))] transition-colors"
                          title="Open in Canvas"
                        >
                          <FileText className="h-3 w-3" />
                          <span>Open in Canvas</span>
                        </button>
                      )}
                    </div>
                    {privacyLevel && (
                      <PrivacyIndicator level={privacyLevel} piiTypesDetected={piiTypesDetected} />
                    )}
                  </div>
                )}
              </>
            )}
          </div>
        )}
      </div>
    </div>
  );
});
