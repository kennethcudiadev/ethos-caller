using System;
using System.Collections.Generic;
using System.Diagnostics;
using System.Globalization;
using System.IO;
using System.Speech.AudioFormat;
using System.Speech.Recognition;
using System.Text;
using System.Threading;

namespace Frogvoice {
  static class Program {
    [STAThread]
    static int Main() {
      Stream stdin = Console.OpenStandardInput();
      Stream stdout = Console.OpenStandardOutput();
      HostSession session = new HostSession(stdout);
      try {
        session.Send(session.Load());
        while (true) {
          byte[] message = NativeIO.ReadMessage(stdin);
          if (message == null) {
            session.Disconnect();
            break;
          }
          session.Handle(Encoding.UTF8.GetString(message));
        }
      } catch (Exception ex) {
        HostLog.Note(ex.ToString());
        try { session.Send("{\"type\":\"error\",\"message\":\"" + Json.Esc(ex.Message) + "\"}"); }
        catch { }
        session.Disconnect();
        return 1;
      }
      return 0;
    }
  }

  static class HostLog {
    public static void Note(string line) {
      try {
        string path = Path.Combine(AppDomain.CurrentDomain.BaseDirectory, "FrogvoiceSpeechHost.log");
        File.AppendAllText(path, DateTime.UtcNow.ToString("o", CultureInfo.InvariantCulture) + " " + line + "\r\n");
      } catch { }
    }
  }

  static class NativeIO {
    public static byte[] ReadMessage(Stream input) {
      byte[] header = ReadExact(input, 4);
      if (header == null) return null;
      int length = BitConverter.ToInt32(header, 0);
      if (length <= 0 || length > 1024 * 1024) {
        throw new InvalidDataException("Native message length is out of range.");
      }
      return ReadExact(input, length);
    }

    public static void WriteMessage(Stream output, string json, object gate) {
      byte[] body = Encoding.UTF8.GetBytes(json);
      byte[] header = BitConverter.GetBytes(body.Length);
      lock (gate) {
        output.Write(header, 0, header.Length);
        output.Write(body, 0, body.Length);
        output.Flush();
      }
    }

    static byte[] ReadExact(Stream input, int count) {
      byte[] buffer = new byte[count];
      int got = 0;
      while (got < count) {
        int n = input.Read(buffer, got, count - got);
        if (n <= 0) return null;
        got += n;
      }
      return buffer;
    }
  }

  static class Json {
    public static string Esc(string value) {
      if (string.IsNullOrEmpty(value)) return "";
      return value.Replace("\\", "\\\\").Replace("\"", "\\\"").Replace("\r", " ").Replace("\n", " ");
    }

    public static string Field(string json, string name) {
      if (string.IsNullOrEmpty(json)) return null;
      string key = "\"" + name + "\"";
      int at = json.IndexOf(key, StringComparison.Ordinal);
      if (at < 0) return null;
      int colon = json.IndexOf(':', at + key.Length);
      if (colon < 0) return null;
      int i = colon + 1;
      while (i < json.Length && char.IsWhiteSpace(json[i])) i++;
      if (i >= json.Length) return null;
      if (json[i] == '"') {
        int end = json.IndexOf('"', i + 1);
        if (end < 0) return null;
        return json.Substring(i + 1, end - i - 1);
      }
      int j = i;
      while (j < json.Length && json[j] != ',' && json[j] != '}') j++;
      return json.Substring(i, j - i).Trim();
    }
  }

  sealed class QueuePcmStream : Stream {
    readonly object gate = new object();
    MemoryStream store = new MemoryStream();
    long baseOffset;
    long readPos;
    long written;
    bool completed;
    public int LastWaitMs;

    public long Written {
      get { lock (gate) return written; }
    }

    public int QueuedMs() {
      lock (gate) {
        long unread = written - readPos;
        if (unread < 0) unread = 0;
        return (int)(unread * 1000 / (16000 * 2));
      }
    }

    public bool WriteChunk(byte[] data) {
      if (data == null || data.Length == 0) return true;
      Stopwatch wait = Stopwatch.StartNew();
      lock (gate) {
        int stalled = 0;
        while (!completed && written - readPos > 16000 * 2 * 4) {
          if (!Monitor.Wait(gate, 200)) stalled++;
          else stalled = 0;
          if (stalled >= 25) {
            LastWaitMs = (int)wait.ElapsedMilliseconds;
            return false;
          }
        }
        LastWaitMs = (int)wait.ElapsedMilliseconds;
        if (completed) return false;
        store.Position = written - baseOffset;
        store.Write(data, 0, data.Length);
        written += data.Length;
        CompactLocked();
        Monitor.PulseAll(gate);
        return true;
      }
    }

    public void Complete() {
      lock (gate) {
        completed = true;
        Monitor.PulseAll(gate);
      }
    }

    void CompactLocked() {
      long keep = readPos - 16000L * 2 * 30;
      if (keep < baseOffset + 16000L * 2 * 10) return;
      if (keep > written) keep = written;
      long drop = keep - baseOffset;
      long remain = written - keep;
      if (remain < 0) remain = 0;
      byte[] kept = new byte[remain];
      store.Position = drop;
      int got = store.Read(kept, 0, (int)remain);
      store.SetLength(0);
      if (got > 0) store.Write(kept, 0, got);
      baseOffset = keep;
    }

    public override int Read(byte[] buffer, int offset, int count) {
      lock (gate) {
        while (written - readPos < count && !completed) Monitor.Wait(gate, 200);
        if (readPos >= written) return 0;
        int n = (int)Math.Min(count, written - readPos);
        store.Position = readPos - baseOffset;
        int got = store.Read(buffer, offset, n);
        readPos += got;
        Monitor.PulseAll(gate);
        return got;
      }
    }

    public override bool CanRead { get { return true; } }
    public override bool CanSeek { get { return true; } }
    public override bool CanWrite { get { return false; } }
    public override long Length {
      get {
        lock (gate) {
          if (completed) return written;
          return written + 16000L * 2 * 3600;
        }
      }
    }
    public override long Position {
      get { lock (gate) return readPos; }
      set { Seek(value, SeekOrigin.Begin); }
    }
    public override void Flush() {}
    public override long Seek(long offset, SeekOrigin origin) {
      lock (gate) {
        long next = origin == SeekOrigin.Current ? readPos + offset : origin == SeekOrigin.End ? written + offset : offset;
        if (next < baseOffset) next = baseOffset;
        if (next > written) next = written;
        if (next < 0) next = 0;
        readPos = next;
        Monitor.PulseAll(gate);
        return readPos;
      }
    }
    public override void SetLength(long value) {}
    public override void Write(byte[] buffer, int offset, int count) {
      throw new NotSupportedException();
    }
  }

  sealed class HostSession : IDisposable {
    readonly Stream stdout;
    readonly object io = new object();
    SpeechRecognitionEngine engine;
    QueuePcmStream stream;
    Stopwatch clock = new Stopwatch();
    readonly List<SpeechMark> speechMarks = new List<SpeechMark>();
    int resultId;
    bool acceptComplete;
    bool running;
    string recognizerId = "";
    string recognizerName = "";
    string culture = "";
    string description = "";

    public HostSession(Stream stdout) {
      this.stdout = stdout;
    }

    public void Send(string json) {
      NativeIO.WriteMessage(stdout, json, io);
    }

    public string Load() {
      Stopwatch watch = Stopwatch.StartNew();
      RecognizerInfo chosen = null;
      foreach (RecognizerInfo info in SpeechRecognitionEngine.InstalledRecognizers()) {
        if (chosen == null && string.Equals(info.Culture.Name, "en-US", StringComparison.OrdinalIgnoreCase)) chosen = info;
      }
      if (chosen == null) {
        return "{\"type\":\"error\",\"message\":\"No en-US Windows speech recognizer is installed.\"}";
      }
      engine = new SpeechRecognitionEngine(chosen);
      long constructMs = watch.ElapsedMilliseconds;
      engine.LoadGrammar(new DictationGrammar());
      long grammarMs = watch.ElapsedMilliseconds;
      try { engine.InitialSilenceTimeout = TimeSpan.FromHours(1); } catch { }
      try { engine.BabbleTimeout = TimeSpan.Zero; } catch { }
      try { engine.EndSilenceTimeout = TimeSpan.FromMilliseconds(400); } catch { }
      try { engine.EndSilenceTimeoutAmbiguous = TimeSpan.FromMilliseconds(500); } catch { }
      engine.SpeechHypothesized += OnHypothesized;
      engine.SpeechRecognized += OnRecognized;
      engine.SpeechRecognitionRejected += OnRejected;
      engine.SpeechDetected += OnDetected;
      engine.RecognizeCompleted += OnCompleted;
      recognizerId = chosen.Id;
      recognizerName = chosen.Name;
      culture = chosen.Culture.Name;
      description = chosen.Description;
      return string.Format(CultureInfo.InvariantCulture,
        "{{\"type\":\"ready\",\"constructMs\":{0},\"grammarMs\":{1},\"id\":\"{2}\",\"name\":\"{3}\",\"culture\":\"{4}\",\"description\":\"{5}\"}}",
        constructMs, grammarMs, Json.Esc(recognizerId), Json.Esc(recognizerName), Json.Esc(culture), Json.Esc(description));
    }

    public void Handle(string json) {
      string type = Json.Field(json, "type") ?? "";
      if (type == "start") Start();
      else if (type == "audio") Audio(Json.Field(json, "pcm"), Json.Field(json, "seq"));
      else if (type == "stop") Stop();
      else if (type == "ping") Send("{\"type\":\"pong\"}");
      else Send("{\"type\":\"error\",\"message\":\"Unknown message.\"}");
    }

    void Start() {
      if (engine == null) {
        Send("{\"type\":\"error\",\"message\":\"The recognizer is not loaded.\"}");
        return;
      }
      if (running) Stop();
      acceptComplete = false;
      speechMarks.Clear();
      stream = new QueuePcmStream();
      int prime = 16000 / 50 * 2;
      stream.WriteChunk(new byte[prime]);
      SpeechAudioFormatInfo format = new SpeechAudioFormatInfo(16000, AudioBitsPerSample.Sixteen, AudioChannel.Mono);
      engine.SetInputToAudioStream(stream, format);
      clock.Restart();
      running = true;
      engine.RecognizeAsync(RecognizeMode.Multiple);
      HostLog.Note("started");
      Send("{\"type\":\"started\",\"sampleRate\":16000,\"input\":\"audio-stream\"}");
    }

    void Audio(string pcm, string seqText) {
      Stopwatch handle = Stopwatch.StartNew();
      int seq = 0;
      int.TryParse(seqText, NumberStyles.Integer, CultureInfo.InvariantCulture, out seq);
      if (!running || stream == null) {
        Send(string.Format(CultureInfo.InvariantCulture, "{{\"type\":\"error\",\"seq\":{0},\"message\":\"Audio arrived before recognition started.\"}}", seq));
        return;
      }
      byte[] data;
      try { data = string.IsNullOrEmpty(pcm) ? new byte[0] : Convert.FromBase64String(pcm); }
      catch (FormatException) {
        Send(string.Format(CultureInfo.InvariantCulture, "{{\"type\":\"error\",\"seq\":{0},\"message\":\"Audio payload was not base64.\"}}", seq));
        return;
      }
      if ((data.Length & 1) == 1) {
        byte[] even = new byte[data.Length - 1];
        Buffer.BlockCopy(data, 0, even, 0, even.Length);
        data = even;
      }
      long writtenBefore = stream.Written;
      bool accepted = stream.WriteChunk(data);
      if (accepted) NoteSpeech(data, writtenBefore);
      int handleMs = (int)handle.ElapsedMilliseconds;
      Send(string.Format(CultureInfo.InvariantCulture,
        "{{\"type\":\"ack\",\"seq\":{0},\"queuedMs\":{1},\"waitMs\":{2},\"accepted\":{3},\"bytes\":{4},\"written\":{5},\"handleMs\":{6}}}",
        seq, stream.QueuedMs(), stream.LastWaitMs, accepted ? "true" : "false", data.Length, stream.Written, handleMs));
    }

    public void Stop() {
      acceptComplete = true;
      running = false;
      if (stream != null) {
        stream.Complete();
        stream = null;
      }
      if (engine != null) {
        try { engine.RecognizeAsyncCancel(); } catch { }
        try { engine.SetInputToNull(); } catch { }
      }
      Send("{\"type\":\"stopped\"}");
    }

    public void Disconnect() {
      acceptComplete = true;
      running = false;
      if (stream != null) {
        stream.Complete();
        stream = null;
      }
      if (engine != null) {
        try { engine.RecognizeAsyncCancel(); } catch { }
        try { engine.SetInputToNull(); } catch { }
      }
    }

    int AudioMs(RecognitionResult result) {
      try {
        if (result == null || result.Audio == null) return -1;
        return (int)result.Audio.AudioPosition.TotalMilliseconds;
      } catch {
        return -1;
      }
    }

    int AudioDurationMs(RecognitionResult result) {
      try {
        if (result == null || result.Audio == null) return -1;
        return (int)result.Audio.Duration.TotalMilliseconds;
      } catch {
        return -1;
      }
    }

    void NoteSpeech(byte[] data, long writtenBefore) {
      int last = -1;
      for (int i = 0; i + 1 < data.Length; i += 2) {
        int sample = data[i] | (data[i + 1] << 8);
        if (sample >= 32768) sample -= 65536;
        int magnitude = sample < 0 ? -sample : sample;
        if (magnitude >= 400) last = i;
      }
      if (last < 0 || clock.IsRunning == false) return;
      int samplesAfter = (data.Length - (last + 2)) / 2;
      if (samplesAfter < 0) samplesAfter = 0;
      int wall = (int)clock.ElapsedMilliseconds - (samplesAfter * 1000 / 16000);
      if (wall < 0) wall = 0;
      int audioMs = (int)((writtenBefore + last) / 32);
      speechMarks.Add(new SpeechMark { audioMs = audioMs, wallMs = wall });
      int cutoff = audioMs - 60000;
      while (speechMarks.Count > 0 && speechMarks[0].audioMs < cutoff) speechMarks.RemoveAt(0);
    }

    int EndpointLatency(int audioEndMs) {
      int spokenWall = -1;
      int limit = audioEndMs + 80;
      for (int i = 0; i < speechMarks.Count; i++) {
        if (speechMarks[i].audioMs <= limit) spokenWall = speechMarks[i].wallMs;
      }
      if (spokenWall < 0) return -1;
      int latency = (int)clock.ElapsedMilliseconds - spokenWall;
      return latency < 0 ? 0 : latency;
    }

    void Emit(string type, RecognitionResult result, bool finalResult) {
      string text = result == null ? "" : result.Text ?? "";
      float confidence = 0;
      try { if (result != null) confidence = result.Confidence; } catch { confidence = 0; }
      int audioMs = AudioMs(result);
      int durationMs = AudioDurationMs(result);
      int audioEndMs = audioMs < 0 || durationMs < 0 ? -1 : audioMs + durationMs;
      int id = 0;
      int latency = -1;
      if (finalResult) {
        resultId++;
        id = resultId;
        if (audioEndMs >= 0) latency = EndpointLatency(audioEndMs);
      }
      Send(string.Format(CultureInfo.InvariantCulture,
        "{{\"type\":\"{0}\",\"text\":\"{1}\",\"audioMs\":{2},\"audioDurationMs\":{3},\"audioEndMs\":{4},\"wallMs\":{5},\"confidence\":{6:0.000},\"resultId\":{7},\"endpointLatencyMs\":{8}}}",
        type, Json.Esc(text), audioMs, durationMs, audioEndMs, (int)clock.ElapsedMilliseconds, confidence, id, latency));
    }

    void OnHypothesized(object sender, SpeechHypothesizedEventArgs e) { Emit("hypothesis", e.Result, false); }
    void OnRecognized(object sender, SpeechRecognizedEventArgs e) { Emit("recognized", e.Result, true); }
    void OnRejected(object sender, SpeechRecognitionRejectedEventArgs e) { Emit("rejected", e.Result, false); }
    void OnDetected(object sender, SpeechDetectedEventArgs e) {
      int audioMs = -1;
      try { audioMs = (int)e.AudioPosition.TotalMilliseconds; } catch { audioMs = -1; }
      Send(string.Format(CultureInfo.InvariantCulture,
        "{{\"type\":\"speech-detected\",\"audioMs\":{0},\"wallMs\":{1}}}",
        audioMs, (int)clock.ElapsedMilliseconds));
    }
    void OnCompleted(object sender, RecognizeCompletedEventArgs e) {
      string error = e.Error == null ? "" : e.Error.Message;
      Send(string.Format(CultureInfo.InvariantCulture,
        "{{\"type\":\"completed\",\"cancelled\":{0},\"error\":\"{1}\",\"wallMs\":{2}}}",
        e.Cancelled ? "true" : "false", Json.Esc(error), (int)clock.ElapsedMilliseconds));
      if (!acceptComplete && running && engine != null && stream != null) {
        try {
          SpeechAudioFormatInfo format = new SpeechAudioFormatInfo(16000, AudioBitsPerSample.Sixteen, AudioChannel.Mono);
          engine.SetInputToAudioStream(stream, format);
          engine.RecognizeAsync(RecognizeMode.Multiple);
        } catch (Exception ex) {
          HostLog.Note(ex.ToString());
          Send("{\"type\":\"error\",\"message\":\"" + Json.Esc(ex.Message) + "\"}");
        }
      }
    }

    sealed class SpeechMark {
      public int audioMs;
      public int wallMs;
    }

    public void Dispose() {
      Disconnect();
      if (engine != null) {
        engine.Dispose();
        engine = null;
      }
    }
  }
}
