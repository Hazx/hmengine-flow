#include <jni.h>
#include <pthread.h>
#include <stdlib.h>
#include <string.h>
#include "_cgo_export.h"

static JavaVM *vm;
static jobject bridge;
static jmethodID protect_method;
static pthread_mutex_t lock = PTHREAD_MUTEX_INITIALIZER;

JNIEXPORT jint JNICALL JNI_OnLoad(JavaVM *machine, void *reserved) { vm=machine;return JNI_VERSION_1_6; }
int hm_protect(int fd) {
    JNIEnv *env=NULL;int attached=0;
    if ((*vm)->GetEnv(vm,(void**)&env,JNI_VERSION_1_6)!=JNI_OK) {
        if ((*vm)->AttachCurrentThread(vm,&env,NULL)!=JNI_OK) return 0;
        attached=1;
    }
    pthread_mutex_lock(&lock);
    jobject local=bridge?(*env)->NewLocalRef(env,bridge):NULL;
    jmethodID method=protect_method;
    pthread_mutex_unlock(&lock);
    int result=local?(*env)->CallBooleanMethod(env,local,method,(jint)fd):0;
    if ((*env)->ExceptionCheck(env)) { (*env)->ExceptionClear(env);result=0; }
    if(local)(*env)->DeleteLocalRef(env,local);
    if(attached)(*vm)->DetachCurrentThread(vm);
    return result;
}
static jstring result(JNIEnv *env,char *text) {
    // JSON is escaped as UTF-8. Decode using String(byte[], UTF_8), not modified UTF-8.
    jclass cls=(*env)->FindClass(env,"java/lang/String");
    jmethodID ctor=(*env)->GetMethodID(env,cls,"<init>","([BLjava/lang/String;)V");
    size_t length=strlen(text);jbyteArray bytes=(*env)->NewByteArray(env,length);
    (*env)->SetByteArrayRegion(env,bytes,0,length,(const jbyte*)text);
    jstring encoding=(*env)->NewStringUTF(env,"UTF-8");
    jstring value=(*env)->NewObject(env,cls,ctor,bytes,encoding);
    free(text);return value;
}
static char *utf8(JNIEnv *env,jstring text) {
    jclass cls=(*env)->FindClass(env,"java/lang/String");
    jmethodID method=(*env)->GetMethodID(env,cls,"getBytes","(Ljava/lang/String;)[B");
    jstring encoding=(*env)->NewStringUTF(env,"UTF-8");
    jbyteArray bytes=(*env)->CallObjectMethod(env,text,method,encoding);
    jsize size=(*env)->GetArrayLength(env,bytes);char *out=malloc(size+1);
    (*env)->GetByteArrayRegion(env,bytes,0,size,(jbyte*)out);out[size]=0;
    (*env)->DeleteLocalRef(env,bytes);(*env)->DeleteLocalRef(env,encoding);(*env)->DeleteLocalRef(env,cls);return out;
}
JNIEXPORT jstring JNICALL Java_net_hmacg_hmengine_flow_NativeCore_start(JNIEnv *env,jobject self,jstring config,jstring home,jstring selected,jint fd,jlong token) {
    pthread_mutex_lock(&lock);
    if(bridge)(*env)->DeleteGlobalRef(env,bridge);
    bridge=(*env)->NewGlobalRef(env,self);
    jclass cls=(*env)->GetObjectClass(env,self);
    protect_method=(*env)->GetMethodID(env,cls,"protectSocket","(I)Z");
    pthread_mutex_unlock(&lock);
    char *c=utf8(env,config),*h=utf8(env,home),*s=utf8(env,selected);
    char *out=HMStart(c,h,s,fd,token);free(c);free(h);free(s);return result(env,out);
}
JNIEXPORT void JNICALL Java_net_hmacg_hmengine_flow_NativeCore_stop(JNIEnv *env,jobject self,jlong token) {
    if(!HMStop(token))return;
    pthread_mutex_lock(&lock);if(bridge)(*env)->DeleteGlobalRef(env,bridge);bridge=NULL;pthread_mutex_unlock(&lock);
}
JNIEXPORT jstring JNICALL Java_net_hmacg_hmengine_flow_NativeCore_latency(JNIEnv *env,jobject self,jboolean diagnostics) {
    return result(env,HMLatency(diagnostics ? 1 : 0));
}
JNIEXPORT void JNICALL Java_net_hmacg_hmengine_flow_NativeCore_cancel(JNIEnv *env,jobject self,jlong token) {HMCancel(token);}
JNIEXPORT jstring JNICALL Java_net_hmacg_hmengine_flow_NativeCore_fetch(JNIEnv *env,jobject self,jstring name) {char *n=utf8(env,name);char *out=HMFetch(n);free(n);return result(env,out);}
JNIEXPORT jstring JNICALL Java_net_hmacg_hmengine_flow_NativeCore_reload(JNIEnv *env,jobject self,jstring config) {char *c=utf8(env,config);char *out=HMReload(c);free(c);return result(env,out);}
