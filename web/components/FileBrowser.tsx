import { useState } from 'react';
import { ChevronRight, Download, Folder, FileText, CornerLeftUp } from 'lucide-react';
import { api } from '../api';
import { bytes } from '../format';
import { useAsync } from '../hooks';
import { ErrorNote, Loading } from './ui';

/** Browse the scene's work directory and download files. Loads only when rendered. */
export function FileBrowser({ space }: { space: string }) {
  const [path, setPath] = useState('.');
  const { data, error, loading } = useAsync(() => api.files(space, path), [space, path]);
  const parts = path === '.' ? [] : path.replace(/^\.\//, '').split('/');
  const up = () => setPath(parts.length <= 1 ? '.' : './' + parts.slice(0, -1).join('/'));
  return (
    <div className="files">
      <div className="files-path">
        <button type="button" className="link" onClick={() => setPath('.')}>根目录</button>
        {parts.map((p, i) => (
          <span key={i}>
            <ChevronRight size={12} />
            <button type="button" className="link" onClick={() => setPath('./' + parts.slice(0, i + 1).join('/'))}>{p}</button>
          </span>
        ))}
      </div>
      {error && <ErrorNote>{error}</ErrorNote>}
      {loading && !data && <Loading />}
      <div className="files-list">
        {path !== '.' && (
          <button type="button" className="file" onClick={up}>
            <CornerLeftUp size={15} />
            <span>上级目录</span>
          </button>
        )}
        {data?.map(f =>
          f.directory ? (
            <button type="button" className="file" key={f.name} onClick={() => setPath(`${path}/${f.name}`)}>
              <Folder size={15} />
              <span>{f.name}</span>
            </button>
          ) : (
            <a className="file" key={f.name} href={api.fileUrl(space, `${path}/${f.name}`)} download>
              <FileText size={15} />
              <span>{f.name}</span>
              <small className="muted">{bytes(f.size)}</small>
              <Download size={14} />
            </a>
          ),
        )}
        {data && !data.length && <p className="muted small">此目录为空。</p>}
      </div>
    </div>
  );
}
