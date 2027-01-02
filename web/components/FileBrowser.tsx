import { useState } from 'react';
import { ChevronRight, Download, Folder, FileText, CornerLeftUp } from 'lucide-react';
import { isTeam } from '../brand';
import { useApp } from '../context';
import { api } from '../api';
import { bytes } from '../format';
import { useAsync } from '../hooks';
import { ErrorNote, Loading } from './ui';
import { createTranslator } from '../i18n';
import catalog from '../locales/work';

const tr = createTranslator(catalog);

/** Browse the scene's work directory and download files. Loads only when rendered. */
export function FileBrowser({ space }: { space: string }) {
  const {state} = useApp();
  const separate = isTeam() && state.actor?.role !== 'owner' && space !== 'guest';
  const [mine, setMine] = useState(separate);
  return <>
    {separate && <div className="button-row">
      <button className="link" aria-pressed={mine} onClick={() => setMine(true)}>{tr('myFiles')}</button>
      <button className="link" aria-pressed={!mine} onClick={() => setMine(false)}>{tr('sharedFiles')}</button>
    </div>}
    <Directory key={space + ':' + mine} space={space} mine={mine} />
  </>;
}

function Directory({space, mine}: {space: string; mine: boolean}) {
  const [path, setPath] = useState('.');
  const { data, error, loading } = useAsync(() => api.files(space, path, mine), [space, path, mine]);
  const parts = path === '.' ? [] : path.replace(/^\.\//, '').split('/');
  const up = () => setPath(parts.length <= 1 ? '.' : './' + parts.slice(0, -1).join('/'));
  return (
    <div className="files">
      <div className="files-path">
        <button type="button" className="link" onClick={() => setPath('.')}>{mine ? tr('myFiles') : tr('spaceRoot')}</button>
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
            <span>{tr('parentFolder')}</span>
          </button>
        )}
        {data?.map(f =>
          f.directory ? (
            <button type="button" className="file" key={f.name} onClick={() => setPath(`${path}/${f.name}`)}>
              <Folder size={15} />
              <span>{f.name}</span>
            </button>
          ) : (
            <a className="file" key={f.name} aria-label={tr('download', { name: f.name })} href={api.fileUrl(space, `${path}/${f.name}`, mine)} download>
              <FileText size={15} />
              <span>{f.name}</span>
              <small className="muted">{bytes(f.size)}</small>
              <Download size={14} />
            </a>
          ),
        )}
        {data && !data.length && <p className="muted small">{tr('emptyFolder')}</p>}
      </div>
    </div>
  );
}
