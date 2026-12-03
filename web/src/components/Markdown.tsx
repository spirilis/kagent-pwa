// Agent replies are markdown. GitHub-flavoured (tables, task lists, autolinks) with single newlines kept, as
// kagent's own UI renders them. No raw-HTML plugin on purpose: HTML in a reply stays literal text, and
// react-markdown's URL transform already drops javascript: and other dangerous schemes.
import { memo } from 'react'
import ReactMarkdown, { type Components } from 'react-markdown'
import remarkBreaks from 'remark-breaks'
import remarkGfm from 'remark-gfm'

const PLUGINS = [remarkGfm, remarkBreaks]

const COMPONENTS: Components = {
  a: ({ node: _node, ...props }) => <a {...props} target="_blank" rel="noopener noreferrer" />,
  // Wide tables and code scroll inside their own frame, so the bubble never outgrows the phone.
  table: ({ node: _node, ...props }) => <div className="md-scroll"><table {...props} /></div>,
  pre: ({ node: _node, ...props }) => <pre className="md-pre" {...props} />,
  // The CSP allows only same-origin images, so a picture in a reply is offered as a link rather than shown
  // broken (with a CSP error in the console).
  img: ({ src, alt }) => (typeof src === 'string' && src
    ? <a href={src} target="_blank" rel="noopener noreferrer">🖼 {alt || 'image'}</a>
    : <span>{alt}</span>),
}

export const Markdown = memo(function Markdown({ text }: { text: string }) {
  return (
    <div className="prose md">
      <ReactMarkdown remarkPlugins={PLUGINS} components={COMPONENTS}>{text}</ReactMarkdown>
    </div>
  )
})
