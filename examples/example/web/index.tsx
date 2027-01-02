// Dashboard part of the example extension: a connector card (id `example`, as on the server) in the private scene.
import {createTranslator, useLocale, brand, ConnectorCard, useApp, type ExtensionWeb} from '../../../web/sdk';
import messages from './messages';

const tr = createTranslator(messages);

function ExampleCard({ space }: { space: string }) {
  useLocale();
  const { state } = useApp();
  return (
    <ConnectorCard space={space} connector="example" description={tr('description')}>
      <p className="muted small">{tr('greeting', {greeting: state.extensions?.example?.greeting ?? '—', agent: brand.agent})}</p>
    </ConnectorCard>
  );
}

export default { connectors: { example: ExampleCard } } satisfies ExtensionWeb;
