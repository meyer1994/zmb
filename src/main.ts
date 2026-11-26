import { Game } from './game.ts';
import './style.css';

const game = new Game('#world');
void game.init().then(() => game.start()).catch((error: unknown) => {
  console.error('Could not start the map viewer:', error);
});
