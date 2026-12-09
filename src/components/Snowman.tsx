import { useApp } from '../state/AppContext';

/**
 * Purely decorative winter snowman. It is opt-in, sits above the page but
 * below dialogs/print, ignores the pointer, hides on narrow screens and is
 * frozen when the user prefers reduced motion (see styles/v113.css).
 */
export function Snowman() {
  const { settings } = useApp();
  if (!settings.winter?.enabled) return null;

  return (
    <div className="snowman-scene" aria-hidden="true">
      <svg viewBox="0 0 118 132" role="presentation">
        {/* snowflakes */}
        <g fill="#9fb6cb">
          <circle className="snow-flake" cx="14" cy="18" r="2.2" />
          <circle className="snow-flake" cx="96" cy="26" r="1.7" />
          <circle className="snow-flake" cx="30" cy="8" r="1.4" />
          <circle className="snow-flake" cx="108" cy="58" r="1.9" />
          <circle className="snow-flake" cx="8" cy="70" r="1.5" />
        </g>

        <g className="snowman-body">
          {/* shadow */}
          <ellipse cx="58" cy="126" rx="42" ry="5" fill="#3b2a1e" opacity="0.12" />

          {/* base */}
          <circle cx="58" cy="106" r="23" fill="#fdfdfb" stroke="#d9cfc2" strokeWidth="1.4" />
          <circle cx="58" cy="79" r="18" fill="#ffffff" stroke="#d9cfc2" strokeWidth="1.4" />

          {/* buttons */}
          <circle cx="58" cy="100" r="2.1" fill="#68452f" />
          <circle cx="58" cy="109" r="2.1" fill="#68452f" />

          {/* scarf tail */}
          <path d="M44 68c-3 8-7 12-11 16 5 2 8 1 10-1 3-4 4-8 3-13z" fill="#b4543c" />
          <rect x="41" y="63" width="34" height="7" rx="3.5" fill="#b4543c" />
          <rect x="41" y="63" width="34" height="2.4" rx="1.2" fill="#cf6a4e" />

          {/* head */}
          <circle cx="58" cy="48" r="15" fill="#ffffff" stroke="#d9cfc2" strokeWidth="1.4" />

          {/* hat */}
          <path d="M43 38h24l-1-5H44z" fill="#38271d" />
          <rect x="41" y="37" width="34" height="4.6" rx="2.3" fill="#38271d" />
          <rect x="46" y="23" width="24" height="15" rx="3" fill="#38271d" />
          <rect x="46" y="34" width="24" height="3" fill="#875b3e" />

          {/* eyes */}
          <g className="snowman-blink">
            <circle cx="52" cy="48" r="1.7" fill="#2c1f17" />
            <circle cx="65" cy="48" r="1.7" fill="#2c1f17" />
          </g>

          {/* carrot nose */}
          <path d="M58 52l9 2.6-9 2.2z" fill="#d98324" />

          {/* smile */}
          <path d="M51 57c2.6 3 7.4 3.4 11 1" fill="none" stroke="#2c1f17" strokeWidth="1.3" strokeLinecap="round" />

          {/* arms */}
          <path d="M41 80c-7-2-12-6-15-11" fill="none" stroke="#7a5238" strokeWidth="2.2" strokeLinecap="round" />
          <g className="snowman-wave">
            <path d="M74 74c7-5 11-10 12-16" fill="none" stroke="#7a5238" strokeWidth="2.2" strokeLinecap="round" />
            <circle cx="86.5" cy="56" r="3.2" fill="#ffffff" stroke="#d9cfc2" strokeWidth="1.2" />
          </g>
        </g>
      </svg>
    </div>
  );
}
