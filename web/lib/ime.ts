// Cross-platform CJK IME composition guard for Enter-to-submit inputs and textareas.
// Handles Chrome, Firefox, Safari/WKWebView (where Enter can fire right after compositionend), and WebView2.
import { useCallback, useRef, type CompositionEvent, type KeyboardEvent } from 'react';

export function isComposingEnter(e: KeyboardEvent, lastCompositionEnd?: number | null): boolean {
  if (e.key !== 'Enter') return false;
  if (e.nativeEvent.isComposing || e.nativeEvent.keyCode === 229) return true;
  if (lastCompositionEnd != null && Math.abs(e.timeStamp - lastCompositionEnd) < 50) return true;
  return false;
}

export function useImeGuard() {
  const lastCompositionEndRef = useRef<number | null>(null);

  const onCompositionEnd = useCallback((e: CompositionEvent) => {
    lastCompositionEndRef.current = e.timeStamp;
  }, []);

  const isImeConfirming = useCallback(
    (e: KeyboardEvent) => isComposingEnter(e, lastCompositionEndRef.current),
    [],
  );

  return { onCompositionEnd, isImeConfirming };
}
