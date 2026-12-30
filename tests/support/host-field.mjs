/**
 * A UI Kit text field as Confluence's page shows it, as measured there: a field given a `value` is
 * put back to the last one the page received after each key, until the render that key caused
 * arrives. While `type` runs, that render always arrives one key late, as on a slow machine. A
 * field without a `value` keeps what was typed, unless the app replaces it with a new field
 * (another key, or one shown again), which starts with its `defaultValue`. Keys go to the handler
 * the page has received, as the host sends them. A real browser proves the same in the hosted
 * journey WM-16.
 *
 * `rendered()` gives the field's node in the app's last render, if it shows one; the test calls
 * `render()` after each render the app sends.
 */
export function hostField(rendered) {
  const now = () => {
    const { key = null, props = null } = rendered() ?? {};
    return { key, props: props && { ...props } };
  };
  // A field the app doesn't show has no text: null.
  const initial = ({ props }) => props && (props.value ?? props.defaultValue ?? '');
  const onItsWay = [];
  let typing = false;
  let received = now();
  let shown = initial(received);
  const show = () => {
    if (received.props && 'value' in received.props) shown = received.props.value;
  };
  const arrive = (count = onItsWay.length) => {
    for (const next of onItsWay.splice(0, count)) {
      if (next.key !== received.key || !received.props || !next.props) shown = initial(next);
      received = next;
      show();
    }
  };
  const enter = (text) => {
    shown = text;
    received.props.onChange({ target: { value: text } });
    show();
  };
  return {
    shown: () => shown,
    enter,
    render() {
      onItsWay.push(now());
      if (!typing) arrive();
    },
    /** Types `text` a key at a time; `last` false leaves the last renders on their way. */
    async type(text) {
      typing = true;
      for (const key of text) {
        const before = onItsWay.length;
        enter(shown + key);
        await new Promise((resolve) => setTimeout(resolve, 5));
        arrive(before);
      }
    },
    /** Every render sent so far arrives, and later ones at once. */
    settle() {
      typing = false;
      arrive();
    },
  };
}
