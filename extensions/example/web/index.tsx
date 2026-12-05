// Dashboard part of the example extension: a connector card (id `example`, as on the server) in the private scene.
import {ConnectorCard, useApp, type ExtensionWeb} from '../../../web/sdk';
function ExampleCard({ space }: { space: string }) {
  const { state } = useApp();
  return (
    <ConnectorCard space={space} connector="example" description="示例扩展：演示扩展如何在看板上加一张卡片。">
      <p className="muted small">问候语：{state.extensions?.example?.greeting ?? '—'}。在聊天里让 Herald 改：owner_config settings example.greeting。</p>
    </ConnectorCard>
  );
}

export default { connectors: { example: ExampleCard } } satisfies ExtensionWeb;
