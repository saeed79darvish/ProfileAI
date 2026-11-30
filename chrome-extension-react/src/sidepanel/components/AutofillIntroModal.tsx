import React from 'react';
import './tailorFlow.css';

export const AUTOFILL_INTRO_KEY = 'profileai_autofill_intro_seen';

interface Props {
  open: boolean;
  onStart: () => void;
  onCancel: () => void;
}

/**
 * Shown once, the first time someone clicks Autofill. A first run leaves gaps,
 * and without this it reads as broken: Autofill only writes what the profile
 * and earlier answers hold, so it fills more with every application.
 */
export const AutofillIntroModal: React.FC<Props> = ({ open, onStart, onCancel }) => {
  if (!open) return null;
  return (
    <div className="att-backdrop" role="presentation" onClick={onCancel}>
      <div className="att-card" role="dialog" aria-modal="true" aria-label="How Autofill works" onClick={(e) => e.stopPropagation()}>
        <h3>Autofill learns as you apply</h3>
        <p>
          This is your first time, so we can fill your details but not every question yet.
          We never guess an answer for you.
        </p>
        <p>
          Answer the questions we leave empty, and we remember them. After a few applications
          we know how you answer, and Autofill fills almost the whole form in one click.
        </p>
        <div className="att-buttons">
          <button type="button" className="tf-btn primary full" onClick={onStart}>Got it, autofill</button>
          <button type="button" className="att-cancel" onClick={onCancel}>Not now</button>
        </div>
      </div>
    </div>
  );
};
