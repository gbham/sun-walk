import {
  getLocationFallbackMessage,
  type LocationFallbackReason,
} from '../location/lisbon-location';

interface LocationFallbackNoticeProps {
  reason: LocationFallbackReason;
  onDismiss: () => void;
}

export function LocationFallbackNotice({
  reason,
  onDismiss,
}: LocationFallbackNoticeProps) {
  return (
    <aside
      className="location-fallback-notice"
      role="status"
      data-testid="location-fallback-notice"
      data-reason={reason}
    >
      <p className="location-fallback-text">
        {getLocationFallbackMessage(reason)}
      </p>
      <button
        type="button"
        className="location-fallback-dismiss"
        aria-label="Dismiss notice"
        onClick={onDismiss}
      >
        Dismiss
      </button>
    </aside>
  );
}
