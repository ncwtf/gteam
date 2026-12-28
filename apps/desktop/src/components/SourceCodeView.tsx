import { highlightSource } from '../lib/syntaxHighlight';

function SourceCodeView({ code, language, className }: { code: string; language?: string | null; className?: string }) {
  const highlighted = highlightSource(code, language);
  return (
    <pre className={`preview-source ${className || ''}`.trim()}>
      <code
        className={`hljs language-${highlighted.language}`}
        dangerouslySetInnerHTML={{ __html: highlighted.html }}
      />
    </pre>
  );
}

export default SourceCodeView;
