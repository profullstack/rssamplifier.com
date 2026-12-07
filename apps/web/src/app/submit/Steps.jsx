import { stepStates } from '../../lib/guided.js';

/**
 * Where the submitter is in the guided add: Website, Check, Review, Badge, Live.
 *
 * Plain markup, an ordered list, so the steps read in order to a screen reader
 * and the current one is announced as such.
 *
 * @param {{ current: string }} props
 */
export default function Steps({ current }) {
  return (
    <ol className="guided-steps" aria-label="Submit steps">
      {stepStates(current).map((step) => (
        <li
          key={step.id}
          className={`guided-step ${step.state}`}
          aria-current={step.state === 'current' ? 'step' : undefined}
        >
          <span className="guided-n" aria-hidden="true">
            {step.state === 'done' ? '✓' : step.n}
          </span>
          {step.label}
        </li>
      ))}
    </ol>
  );
}
