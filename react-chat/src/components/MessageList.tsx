import { useEffect, useLayoutEffect, useRef, useState } from 'react';
import { useChatStore } from '../store/useChatStore';
import { useConversationStore } from '../store/useConversationStore';
import { PROFILE_PICTURES } from '../constants/profilePictures';
import { getUserIdLabel } from '../utils/userIdLabel';
import type { ChatImage, Message, ReplyPreview } from '../types/message';
import './MessageList.css';
import api from '../services/api';
import {
  getCachedMessages,
  mergeCachedMessages,
  mergeMessages,
} from '../services/messageCache';
import { getYouTubeVideoId, VIDEO_PLAYER_MEDIA_QUERY } from '../utils/youtube';
import { MessageQuote } from './MessageQuote';

const URL_PATTERN = /https?:\/\/[^\s<>]+/gi;

interface MessagesResponse {
  messages: Message[];
}

interface MessageListProps {
  onYouTubeVideoSelect: (videoId: string) => void;
}

interface LinkifiedPart {
  text: string;
  url?: string;
}

interface TrimmedUrl {
  url: string;
  trailingText: string;
}

const BOTTOM_SCROLL_THRESHOLD_PX = 8;

function isScrolledToBottom(element: HTMLElement) {
  return (
    element.scrollHeight - element.scrollTop - element.clientHeight <=
    BOTTOM_SCROLL_THRESHOLD_PX
  );
}

function trimUrlPunctuation(candidate: string): TrimmedUrl {
  let url = candidate;
  let trailingText = '';

  while (/[.,!?;:'"]$/.test(url)) {
    trailingText = url.slice(-1) + trailingText;
    url = url.slice(0, -1);
  }

  const pairs = [
    ['(', ')'],
    ['[', ']'],
    ['{', '}'],
  ] as const;

  for (const [opening, closing] of pairs) {
    while (
      url.endsWith(closing) &&
      url.split(closing).length - 1 > url.split(opening).length - 1
    ) {
      trailingText = closing + trailingText;
      url = url.slice(0, -1);
    }
  }

  return { trailingText, url };
}

function splitMessageLinks(text: string): LinkifiedPart[] {
  const parts: LinkifiedPart[] = [];
  let previousEnd = 0;

  for (const match of text.matchAll(URL_PATTERN)) {
    const matchIndex = match.index;
    if (matchIndex > previousEnd) {
      parts.push({ text: text.slice(previousEnd, matchIndex) });
    }

    const candidate = match[0];
    const { url, trailingText } = trimUrlPunctuation(candidate);
    parts.push({ text: url, url });
    if (trailingText) parts.push({ text: trailingText });
    previousEnd = matchIndex + candidate.length;
  }

  if (previousEnd < text.length) {
    parts.push({ text: text.slice(previousEnd) });
  }

  return parts;
}

function MessageText({
  text,
  pingLabels,
  onYouTubeVideoSelect,
}: {
  text: string;
  pingLabels?: string[];
  onYouTubeVideoSelect: (videoId: string) => void;
}) {
  const handleLinkClick = (event: React.MouseEvent<HTMLAnchorElement>, url: string) => {
    const videoId = getYouTubeVideoId(url);
    if (!videoId || !window.matchMedia(VIDEO_PLAYER_MEDIA_QUERY).matches) return;

    event.preventDefault();
    onYouTubeVideoSelect(videoId);
  };

  return (
    <p className="message-text">
      {splitMessageLinks(text).map((part, index) => {
        if (part.url) {
          return (
            <a
              key={`${index}-${part.url}`}
              className="message-link"
              href={part.url}
              target="_blank"
              rel="noopener noreferrer"
              onClick={(event) => handleLinkClick(event, part.url!)}
            >
              {part.text}
            </a>
          );
        }

        return <MentionText key={`${index}-${part.text}`} text={part.text} pingLabels={pingLabels} />;
      })}
    </p>
  );
}

function MentionText({
  text,
  pingLabels,
}: {
  text: string;
  pingLabels?: string[];
}) {
  if (!pingLabels || pingLabels.length === 0) {
    return <>{text}</>;
  }

  const pattern = new RegExp(`(@(?:${pingLabels.map(escapeRegExp).join('|')}))`, 'i');
  const parts = text.split(pattern);

  return (
    <>
      {parts.map((part, index) =>
        pattern.test(part) ? (
          <span key={index} className="message-ping">
            {part}
          </span>
        ) : (
          part
        ),
      )}
    </>
  );
}

function escapeRegExp(value: string) {
  return value.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

function getProfilePictureSrc(message: Message) {
  if (message.profilePictureUrl) {
    return message.profilePictureUrl;
  }

  return PROFILE_PICTURES[message.profilePictureIndex] ?? PROFILE_PICTURES[0];
}

function getMessagePingLabels(message: Message): string[] {
  return (message.pingedUserIds ?? []).map((userId) => getUserIdLabel(userId).label);
}

function toReplyPreview(message: Message): ReplyPreview {
  return {
    id: message.id,
    sender: message.sender,
    userId: message.userId,
    text: message.text,
    profilePictureIndex: message.profilePictureIndex,
    profilePictureUrl: message.profilePictureUrl,
    imageUrl: message.image?.url ?? null,
  };
}

const MESSAGE_TIME_FORMATTER = new Intl.DateTimeFormat('en-US', {
  hour: 'numeric',
  minute: '2-digit',
  hour12: true,
  timeZone: 'Etc/GMT+4',
});

function UserIdBadge({ userId }: { userId?: string | null }) {
  if (!userId) {
    return null;
  }

  const { label, colorIndex } = getUserIdLabel(userId);

  return (
    <span
      className={`message-user-id message-user-id-${colorIndex}`}
      aria-label={`Anonymous user ID: ${userId}`}
    >
      {label}
    </span>
  );
}

function MessageTimestamp({ timestamp }: { timestamp: number }) {
  const sentAt = new Date(timestamp);

  if (Number.isNaN(sentAt.getTime())) {
    return null;
  }

  return (
    <time
      className="message-timestamp"
      dateTime={sentAt.toISOString()}
      aria-label={`Sent at ${MESSAGE_TIME_FORMATTER.format(sentAt)}`}
    >
      {MESSAGE_TIME_FORMATTER.format(sentAt)}
    </time>
  );
}

function MessageImage({ image, sender }: { image: ChatImage; sender: string }) {
  const dialogRef = useRef<HTMLDialogElement>(null);
  const [failed, setFailed] = useState(false);

  return (
    <>
      <button
        type="button"
        className="message-image-button"
        style={{
          width: Math.min(320, image.width, 260 * image.width / image.height),
          aspectRatio: `${image.width} / ${image.height}`,
        }}
        onClick={() => dialogRef.current?.showModal()}
        disabled={failed}
        aria-label={`View image sent by ${sender}`}
      >
        {failed ? <span>Image unavailable</span> : (
          <img
            src={image.url}
            alt={`Image sent by ${sender}`}
            width={image.width}
            height={image.height}
            loading="lazy"
            onError={() => setFailed(true)}
          />
        )}
      </button>
      <dialog
        ref={dialogRef}
        className="message-image-viewer"
        aria-label={`Image sent by ${sender}`}
        onClick={(event) => {
          if (event.target === event.currentTarget) dialogRef.current?.close();
        }}
      >
        <button type="button" onClick={() => dialogRef.current?.close()} aria-label="Close image">X</button>
        <img src={image.url} alt={`Image sent by ${sender}`} loading="lazy" />
      </dialog>
    </>
  );
}

export function MessageList({ onYouTubeVideoSelect }: MessageListProps) {
  const messages = useChatStore((s) => s.messages);
  const userId = useChatStore((s) => s.userId);
  const setMessages = useChatStore((s) => s.setMessages);
  const replyingTo = useChatStore((s) => s.replyingTo);
  const setReplyingTo = useChatStore((s) => s.setReplyingTo);
  const activeConversationId = useConversationStore((s) => s.activeConversationId);
  const messageListRef = useRef<HTMLDivElement>(null);
  const hasSnappedToHistoryRef = useRef(false);
  const isSnappedToBottomRef = useRef(true);
  const [loadedConversationId, setLoadedConversationId] = useState<string | null>(null);
  const hasLoadedHistory = loadedConversationId === activeConversationId;

  useEffect(() => {
    let cancelled = false;
    hasSnappedToHistoryRef.current = false;

    const fetchMessages = async () => {
      const cached = await getCachedMessages(activeConversationId);
      if (cancelled) return;

      if (cached) {
        setMessages(cached);
        setLoadedConversationId(activeConversationId);
      }

      const latestCachedTimestamp = cached?.reduce(
        (latest, message) => Math.max(latest, message.timestamp),
        0,
      ) ?? 0;

      try {
        const response = await api.get<MessagesResponse>(
          `/conversations/${encodeURIComponent(activeConversationId)}/messages`,
          latestCachedTimestamp > 0
            ? { params: { after: Math.max(0, latestCachedTimestamp - 1) } }
            : undefined,
        );
        if (cancelled) return;

        const incoming = response.data.messages;
        if (cached && incoming.length === 0) return;

        const liveMessages = useChatStore
          .getState()
          .messages.filter(
            (message) => (message.conversationId || 'public') === activeConversationId,
          );
        const nextMessages = mergeMessages(
          mergeMessages(cached ?? [], liveMessages),
          incoming,
        );
        setMessages(nextMessages);
        setLoadedConversationId(activeConversationId);
        await mergeCachedMessages(activeConversationId, nextMessages);
      } catch {
        if (cancelled) return;
        if (!cached) {
          setLoadedConversationId(activeConversationId);
        }
      }
    };

    fetchMessages();

    return () => {
      cancelled = true;
    };
  }, [setMessages, activeConversationId]);

  useLayoutEffect(() => {
    if (!hasLoadedHistory || !messageListRef.current) return;

    if (!hasSnappedToHistoryRef.current) {
      messageListRef.current.scrollTop = messageListRef.current.scrollHeight;
      hasSnappedToHistoryRef.current = true;
      isSnappedToBottomRef.current = true;
      return;
    }

    if (!isSnappedToBottomRef.current) return;

    messageListRef.current.scrollTo({
      top: messageListRef.current.scrollHeight,
      behavior: 'smooth',
    });
    isSnappedToBottomRef.current = true;
  }, [hasLoadedHistory, messages.length]);

  const handleScroll = () => {
    if (!messageListRef.current) return;

    isSnappedToBottomRef.current = isScrolledToBottom(messageListRef.current);
  };

  const renderReplyButton = (message: Message, isSelected: boolean) => (
    <button
      type="button"
      className={`message-reply-button${isSelected ? ' message-reply-button-active' : ''}`}
      onClick={() => setReplyingTo(toReplyPreview(message))}
      aria-label={`Reply to ${message.sender}`}
      aria-pressed={isSelected}
      title="Reply"
    >
      <i className="fa-solid fa-reply" aria-hidden="true"></i>
    </button>
  );

  return (
    <div ref={messageListRef} className="message-list" onScroll={handleScroll}>
      {messages.map((msg: Message) => {
        const isSelf = msg.userId === userId;
        const isReplyTarget = replyingTo?.id === msg.id;

        return (
          <div
            key={msg.id}
            className={`message-item${isSelf ? ' message-item-self' : ''}${
              isReplyTarget ? ' message-item-reply-target' : ''
            }`}
          >
            <img
              className="message-profile-pic"
              src={getProfilePictureSrc(msg)}
              alt="profile"
            />
            <div className="message-content">
              <div className="message-header">
                <span className="message-sender">{msg.sender}</span>
                {isSelf && <span className="message-self-label">You</span>}
                <span className="message-metadata">
                  <UserIdBadge userId={msg.userId} />
                  <MessageTimestamp timestamp={msg.timestamp} />
                </span>
              </div>
              {msg.replyTo && <MessageQuote reply={msg.replyTo} />}
              {msg.image && <MessageImage key={msg.image.id} image={msg.image} sender={msg.sender} />}
              {msg.text && (
                <MessageText
                  text={msg.text}
                  pingLabels={getMessagePingLabels(msg)}
                  onYouTubeVideoSelect={onYouTubeVideoSelect}
                />
              )}
            </div>
            {renderReplyButton(msg, isReplyTarget)}
          </div>
        );
      })}
    </div>
  );
}
