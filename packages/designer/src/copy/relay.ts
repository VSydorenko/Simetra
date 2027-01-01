// Прохід крізь `docker exec`: контейнер копії мережі не має, тож кожне
// з'єднання йде вводом і виводом окремого процесу в ньому.
import type { ChildProcessWithoutNullStreams } from "node:child_process"
import type { Socket } from "node:net"

/**
 * Один процес на напрям: блокувальний запис дає зворотний тиск сам, а два
 * напрями не можуть чекати один на одного. Кінець вводу закриває лише свою
 * половину з'єднання — відповідь ще дочитується. Навпаки не можна: коли
 * закрив з'єднання бік контейнера, закінчується весь прохід, бо `docker exec`
 * не вміє закінчити вивід і далі приймати ввід. Ні Postgres, ні `libpq` так
 * не роблять. Perl — бо він є в базовому образі, а `socat` чи `nc` немає.
 */
const RELAY = `
use IO::Socket::INET;
use Socket qw(IPPROTO_TCP TCP_NODELAY);
$SIG{PIPE} = "IGNORE";
sub copy {
  my ($from, $to) = @_;
  while (sysread($from, my $chunk, 65536)) {
    for (my $sent = 0; $sent < length $chunk;) {
      $sent += syswrite($to, $chunk, length($chunk) - $sent, $sent) || return;
    }
  }
}
sub relay {
  my ($socket) = @_;
  setsockopt($socket, IPPROTO_TCP, TCP_NODELAY, 1);
  my $writer = fork;
  defined $writer or exit 1;
  if ($writer == 0) {
    copy(\\*STDIN, $socket);
    shutdown($socket, 1);
    exit 0;
  }
  copy($socket, \\*STDOUT);
  kill "KILL", $writer;
  exit 0;
}
`

/** З'єднання designer → сервер копії. */
export const DIAL = [
  "perl",
  "-e",
  `${RELAY} relay(IO::Socket::INET->new("127.0.0.1:5432") || exit 1);`,
]

/** Одне з'єднання з контейнера → designer; порт — першим рядком stderr. */
export const LISTEN = [
  "perl",
  "-e",
  `${RELAY}
my $listener = IO::Socket::INET->new(Listen => 1, LocalAddr => "127.0.0.1") || exit 1;
print STDERR $listener->sockport . "\\n";
my $socket = $listener->accept || exit 1;
close $listener;
relay($socket);`,
]

/** Joins both directions of `socket` (`allowHalfOpen`) and a relay process. */
export function joinRelay(
  socket: Socket,
  relay: ChildProcessWithoutNullStreams
): void {
  // Обрив будь-якого боку — звичайний кінець з'єднання: про нього скаже той,
  // хто ним говорив, а необроблена подія зняла б увесь процес
  socket.on("error", () => undefined)
  relay.on("error", () => socket.destroy())
  relay.stdin.on("error", () => undefined)
  relay.stderr.resume()
  socket.pipe(relay.stdin)
  relay.stdout.pipe(socket)
  socket.once("close", () => relay.kill())
  relay.once("close", () => socket.destroySoon())
}
