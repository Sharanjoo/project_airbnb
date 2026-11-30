import { useState } from 'react';

// Five stars. <Stars value={4.5} /> only shows a rating. <StarInput value={rating} onChange={...} /> lets someone pick one.

export function starsText(value) {
  const full = Math.max(0, Math.min(5, Math.round(Number(value) || 0)));
  return '★'.repeat(full) + '☆'.repeat(5 - full);
}

export function Stars({ value, label }) {
  return (
    <span className="stars" role="img" aria-label={`${label ? `${label}: ` : ''}${Number(value) || 0} out of 5`}>
      {starsText(value)}
    </span>
  );
}

export function StarInput({ value, onChange, label }) {
  const [hover, setHover] = useState(0);
  const shown = hover || value;
  return (
    <span className="star-input" role="radiogroup" aria-label={label} onMouseLeave={() => setHover(0)}>
      {[1, 2, 3, 4, 5].map((n) => (
        <button
          key={n}
          type="button"
          role="radio"
          aria-checked={value === n}
          aria-label={`${n} star${n === 1 ? '' : 's'}`}
          className={n <= shown ? 'star on' : 'star'}
          onMouseEnter={() => setHover(n)}
          onFocus={() => setHover(n)}
          onBlur={() => setHover(0)}
          onClick={() => onChange(n)}
        >
          {n <= shown ? '★' : '☆'}
        </button>
      ))}
    </span>
  );
}
