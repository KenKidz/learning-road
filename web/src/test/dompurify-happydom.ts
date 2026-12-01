// Workaround for happy-dom v21 where Node.prototype.nodeName getter returns ''
// on Element/Text/Comment nodes instead of following the DOM spec. DOMPurify 3.5+
// reads Node.prototype.nodeName directly via Object.getOwnPropertyDescriptor.
if (typeof window !== 'undefined' && typeof Node !== 'undefined' && typeof document !== 'undefined') {
  const descriptor = Object.getOwnPropertyDescriptor(Node.prototype, 'nodeName');
  const originalGetter = descriptor?.get;
  if (originalGetter) {
    const probe = document.createElement('div');
    if (originalGetter.call(probe) === '') {
      Object.defineProperty(Node.prototype, 'nodeName', {
        configurable: true,
        enumerable: descriptor.enumerable ?? false,
        get(this: Node) {
          const base = originalGetter.call(this) as string;
          if (base) return base;
          if (this.nodeType === 1) return (this as Element).tagName;
          if (this.nodeType === 3) return '#text';
          if (this.nodeType === 8) return '#comment';
          if (this.nodeType === 9) return '#document';
          if (this.nodeType === 11) return '#document-fragment';
          return base;
        },
      });
    }
  }
}
