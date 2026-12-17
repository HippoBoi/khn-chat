import type { ReplyPreview } from '../types/message';
import './MessageQuote.css';

interface MessageQuoteProps {
  reply: ReplyPreview;
  onRemove?: () => void;
}

export function MessageQuote({ reply, onRemove }: MessageQuoteProps) {
  const text = reply.text.trim();

  return (
    <div className="message-quote">
      {reply.imageUrl ? (
        <img className="message-quote-image" src={reply.imageUrl} alt="Quoted image" />
      ) : null}
      <div className="message-quote-body">
        <span className="message-quote-sender">{reply.sender}</span>
        <p className="message-quote-text">{text || (reply.imageUrl ? 'Photo' : 'Message')}</p>
      </div>
      {onRemove ? (
        <button
          type="button"
          className="message-quote-remove"
          onClick={onRemove}
          aria-label="Cancel reply"
          title="Cancel reply"
        >
          <i className="fa-solid fa-xmark" aria-hidden="true"></i>
        </button>
      ) : null}
    </div>
  );
}
