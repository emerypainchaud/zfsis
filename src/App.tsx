import { MainWindow } from '@/components/Layout/MainWindow';
import { ErrorBoundary } from '@/components/ErrorBoundary';

function App() {
  return (
    <ErrorBoundary>
      <MainWindow />
    </ErrorBoundary>
  );
}

export default App;
