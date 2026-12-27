export interface CompletionFocus {
  finish: (target: HTMLElement | null) => boolean;
  cancel: () => void;
}

// Observe intent only while this operation is pending, including disabled-button blur.
export function beginCompletionFocus(explicit = false): CompletionFocus {
  const origin = document.activeElement;
  const href = window.location.href;
  let eligible = explicit || (origin instanceof HTMLElement && origin.matches(":focus-visible"));
  const cancel = () => {
    eligible = false;
    document.removeEventListener("keydown", cancel, true);
    document.removeEventListener("pointerdown", cancel, true);
    document.removeEventListener("wheel", cancel, true);
    document.removeEventListener("focusin", changedFocus, true);
    document.removeEventListener("visibilitychange", changedVisibility);
    window.removeEventListener("blur", cancel);
  };
  const changedFocus = (event: FocusEvent) => {
    if (event.target !== origin && event.target !== document.body) cancel();
  };
  const changedVisibility = () => {
    if (document.hidden) cancel();
  };
  if (eligible) {
    document.addEventListener("keydown", cancel, true);
    document.addEventListener("pointerdown", cancel, true);
    document.addEventListener("wheel", cancel, { capture: true, passive: true });
    document.addEventListener("focusin", changedFocus, true);
    document.addEventListener("visibilitychange", changedVisibility);
    window.addEventListener("blur", cancel);
  }
  return {
    cancel,
    finish(target) {
      const focus =
        eligible &&
        window.location.href === href &&
        target?.isConnected &&
        (document.activeElement === origin || document.activeElement === document.body);
      cancel();
      if (focus) target?.focus();
      return Boolean(focus);
    },
  };
}
